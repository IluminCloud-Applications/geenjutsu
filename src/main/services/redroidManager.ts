import { exec, spawn, ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import http from 'http';
import net from 'net';
import { app, net as electronNet } from 'electron';
import os from 'os';
import { SocksClient } from 'socks';
import { Profile } from '../../types';
import { DataStore } from './dataStore';
import { AndroidFingerprintService } from './androidFingerprintService';
import {
  ANDROID_STEALTH_CONFIG,
  generateSamsungMac,
  generateSamsungSerial,
  generateAndroidId,
  generateLuhnImei,
} from '../../shared/androidConfig';

interface ProxyForwarder {
  port: number;
  close: () => void;
}

interface RunningContainerInfo {
  profileId: string;
  containerId: string;
  adbPort: number;
  scrcpyProcess?: ChildProcess;
  proxyForwarder?: ProxyForwarder;
  startedAt: number;
}

class RedroidManagerEmitter extends EventEmitter {}

export class RedroidManager {
  private static emitter = new RedroidManagerEmitter();
  private static runningProfiles = new Map<string, RunningContainerInfo>();
  private static baseAdbPort = 55550;
  private static installLocks = new Map<string, Promise<any>>();

  private static async withInstallLock<T>(profileId: string, task: () => Promise<T>): Promise<T> {
    const current = this.installLocks.get(profileId) || Promise.resolve();
    let release: () => void = () => {};
    const next = new Promise<void>((r) => { release = r; });
    this.installLocks.set(profileId, current.then(() => next, () => next));
    try {
      await current;
      return await task();
    } finally {
      release();
    }
  }

  static on(event: 'status_changed', listener: (payload: { profileId: string; status: 'idle' | 'running' | 'launching' }) => void) {
    this.emitter.on(event, listener);
  }

  private static execAsync(command: string, timeoutMs = 30000): Promise<{ stdout: string; stderr: string; code: number }> {
    return new Promise((resolve) => {
      const isLinux = process.platform === 'linux';
      const hasDockerSock = isLinux && fs.existsSync('/var/run/docker.sock');
      exec(command, {
        timeout: timeoutMs,
        env: {
          ...process.env,
          ...(hasDockerSock ? { DOCKER_HOST: 'unix:///var/run/docker.sock', DOCKER_CONTEXT: 'default' } : {}),
        },
      }, (error, stdout, stderr) => {
        resolve({
          stdout: stdout ? stdout.trim() : '',
          stderr: stderr ? stderr.trim() : '',
          code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        });
      });
    });
  }

  /**
   * Auto-recuperação universal de módulos de rede do kernel Linux (veth, iptables, netfilter)
   * Garante funcionamento contínuo mesmo após reboot do computador em qualquer distribuição.
   */
  private static async recoverLinuxNetworkModules(): Promise<void> {
    if (process.platform !== 'linux') return;
    try {
      console.log('[RedroidManager] Recuperando módulos de rede do kernel Linux (veth, iptables, netfilter)...');
      await this.execAsync(
        'modprobe veth xt_tcpudp iptable_nat xt_nat nf_nat br_netfilter 2>/dev/null || ' +
        'sudo -n modprobe veth xt_tcpudp iptable_nat xt_nat nf_nat br_netfilter 2>/dev/null || true',
        5000
      );

      const lsmod = await this.execAsync('lsmod');
      if (!lsmod.stdout.includes('veth')) {
        await this.execAsync(
          'pkexec bash -c "modprobe veth xt_tcpudp iptable_nat xt_nat nf_nat br_netfilter 2>/dev/null; ' +
          'mkdir -p /etc/modules-load.d && printf \'veth\\nxt_tcpudp\\niptable_nat\\nxt_nat\\nnf_nat\\nbr_netfilter\\n\' > /etc/modules-load.d/docker-netfilter.conf" 2>/dev/null || true',
          15000
        );
      }
    } catch (err) {
      console.warn('[RedroidManager] Aviso na recuperação de módulos de rede Linux:', err);
    }
  }

  /**
   * Garante a existência do par de chaves ADB (~/.android/adbkey / adbkey.pub) no host,
   * gerando-o automaticamente no primeiro uso para qualquer usuário do sistema.
   */
  private static async ensureHostAdbKey(): Promise<string | null> {
    const adbDir = path.join(os.homedir(), '.android');
    const adbKeyPub = path.join(adbDir, 'adbkey.pub');
    if (fs.existsSync(adbKeyPub)) {
      return adbKeyPub;
    }

    try {
      if (!fs.existsSync(adbDir)) {
        fs.mkdirSync(adbDir, { recursive: true });
      }
      await this.execAsync('adb start-server', 5000);
      if (fs.existsSync(adbKeyPub)) {
        return adbKeyPub;
      }
      await this.execAsync(`adb keygen "${path.join(adbDir, 'adbkey')}"`, 5000);
      if (fs.existsSync(adbKeyPub)) {
        return adbKeyPub;
      }
    } catch {}

    return fs.existsSync(adbKeyPub) ? adbKeyPub : null;
  }

  /**
   * Injeta e autoriza a chave pública do host no container com permissões estritas (0644 system:shell),
   * habilita globalmente o ADB e assegura que adbd esteja ativo na porta TCP 5555.
   */
  private static async injectAndAuthorizeAdbKey(containerId: string): Promise<void> {
    try {
      const pubKeyPath = await this.ensureHostAdbKey();
      if (pubKeyPath && fs.existsSync(pubKeyPath)) {
        const keyContent = fs.readFileSync(pubKeyPath, 'utf8').trim();
        if (keyContent) {
          const escaped = keyContent.replace(/'/g, "'\\''");
          await this.execAsync(
            `docker exec ${containerId} sh -c "` +
            `mkdir -p /data/misc/adb 2>/dev/null; ` +
            `printf '%s\\n' '${escaped}' > /data/misc/adb/adb_keys; ` +
            `chmod 755 /data/misc/adb 2>/dev/null; ` +
            `chmod 644 /data/misc/adb/adb_keys 2>/dev/null; ` +
            `chown -R system:shell /data/misc/adb 2>/dev/null; ` +
            `settings put global adb_enabled 1 2>/dev/null; ` +
            `setprop service.adb.tcp.port 5555; ` +
            `setprop ctl.restart adbd; ` +
            `true"`,
            6000
          );
          return;
        }
      }
    } catch (err) {
      console.warn('[RedroidManager] Aviso ao autorizar adbkey no container:', err);
    }

    await this.execAsync(
      `docker exec ${containerId} sh -c "` +
      `mkdir -p /data/misc/adb 2>/dev/null; ` +
      `chmod 755 /data/misc/adb 2>/dev/null; ` +
      `chmod 644 /data/misc/adb/adb_keys 2>/dev/null; ` +
      `chown -R system:shell /data/misc/adb 2>/dev/null; ` +
      `settings put global adb_enabled 1 2>/dev/null; ` +
      `setprop service.adb.tcp.port 5555; ` +
      `setprop ctl.restart adbd; ` +
      `true"`,
      5000
    );
  }

  static isInstanceRunning(profileId: string): boolean {
    return this.runningProfiles.has(profileId);
  }

  static getRunningInstanceIds(): string[] {
    return Array.from(this.runningProfiles.keys());
  }

  static async getRunningProfileIds(): Promise<string[]> {
    const { stdout, code } = await this.execAsync(
      'docker ps --filter "name=geenjutsu-android-" --format "{{.Names}}"'
    );
    if (code !== 0 || !stdout) {
      return Array.from(this.runningProfiles.keys());
    }

    const runningInDocker = stdout
      .split('\n')
      .map(name => name.trim().replace(/^geenjutsu-android-/, ''))
      .filter(Boolean);

    return Array.from(new Set([...runningInDocker, ...this.runningProfiles.keys()]));
  }

  private static getDockerBinderFlags(): string {
    if (process.platform !== 'linux') return '';

    // Se o kernel suporta binderfs (Linux 5.x/6.x/7.x), o container Redroid com flag --privileged
    // monta e gerencia autonomamente o seu próprio /dev/binderfs.
    // Tentar mapear links simbólicos do host causa 'No such device or address' (ENODEV).
    if (fs.existsSync('/dev/binderfs')) {
      return '';
    }

    // Apenas em caso de nós de caractere reais em /dev sem binderfs
    const flags: string[] = [];
    const nodes = ['binder', 'hwbinder', 'vndbinder'];

    for (const node of nodes) {
      const directPath = `/dev/${node}`;
      if (fs.existsSync(directPath)) {
        try {
          const stat = fs.lstatSync(directPath);
          if (!stat.isSymbolicLink() && stat.isCharacterDevice()) {
            flags.push(`--device ${directPath}:/dev/${node}`);
          }
        } catch {}
      }
    }

    return flags.join(' ');
  }

  /**
   * Resolve inteligentemente a imagem Android Stealth própria:
   * 1. Imagem no GHCR versão específica tag 1.3 (se já baixada localmente)
   * 2. Tenta fazer pull da versão específica 1.3 do GHCR
   * 3. Imagem local compilada (geenjutsu/android12-camoufox:latest)
   * 4. Imagem em cache latest do GHCR
   */
  private static async resolveStealthImage(): Promise<string> {
    const ghcrCheck = await this.execAsync(`docker image inspect ${ANDROID_STEALTH_CONFIG.REMOTE_IMAGE}`);
    if (ghcrCheck.code === 0) {
      return ANDROID_STEALTH_CONFIG.REMOTE_IMAGE;
    }

    // Se a versão exata (1.3) ainda não está no Docker local, baixa do GHCR
    console.log(`[RedroidManager] Baixando imagem Android Stealth do GHCR (${ANDROID_STEALTH_CONFIG.REMOTE_IMAGE})...`);
    const pullResult = await this.execAsync(`docker pull ${ANDROID_STEALTH_CONFIG.REMOTE_IMAGE}`, 300000);
    if (pullResult.code === 0) {
      return ANDROID_STEALTH_CONFIG.REMOTE_IMAGE;
    }

    // Fallback: imagem local de desenvolvimento ou cache anterior
    const localCheck = await this.execAsync(`docker image inspect ${ANDROID_STEALTH_CONFIG.LOCAL_IMAGE}`);
    if (localCheck.code === 0) {
      return ANDROID_STEALTH_CONFIG.LOCAL_IMAGE;
    }

    const ghcrLatestCheck = await this.execAsync(`docker image inspect ${ANDROID_STEALTH_CONFIG.REMOTE_IMAGE_LATEST}`);
    if (ghcrLatestCheck.code === 0) {
      return ANDROID_STEALTH_CONFIG.REMOTE_IMAGE_LATEST;
    }

    return ANDROID_STEALTH_CONFIG.REMOTE_IMAGE;
  }

  /**
   * Verifica se uma porta TCP está livre para bind no host em 0.0.0.0
   */
  private static isPortAvailable(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const server = net.createServer();
      server.unref();
      server.once('error', () => {
        resolve(false);
      });
      server.once('listening', () => {
        server.close(() => {
          resolve(true);
        });
      });
      server.listen(port, '0.0.0.0');
    });
  }

  /**
   * Verifica se uma porta ADB está totalmente desimpedida para uso do Android
   */
  private static async isAdbPortFree(port: number, excludeProfileId?: string): Promise<boolean> {
    for (const [pId, info] of this.runningProfiles.entries()) {
      if (pId !== excludeProfileId && info.adbPort === port) {
        return false;
      }
    }
    return await this.isPortAvailable(port);
  }

  /**
   * Obtém dinamicamente a porta ADB do host mapeada para a porta 5555 do container Docker.
   * Se requireActive for true, exige que a porta esteja ativamente publicada via docker port.
   */
  private static async getContainerMappedAdbPort(containerName: string, requireActive = false): Promise<number | null> {
    const res = await this.execAsync(`docker port ${containerName} 5555/tcp`);
    if (res.code === 0 && res.stdout) {
      const match = res.stdout.match(/:(\d+)/);
      if (match) {
        return parseInt(match[1], 10);
      }
    }

    if (requireActive) {
      return null;
    }

    const inspectRes = await this.execAsync(
      `docker inspect ${containerName} --format '{{(index (index .HostConfig.PortBindings "5555/tcp") 0).HostPort}}'`
    );
    if (inspectRes.code === 0 && inspectRes.stdout.trim()) {
      const p = parseInt(inspectRes.stdout.trim(), 10);
      if (!isNaN(p) && p > 0) return p;
    }

    return null;
  }

  /**
   * Encontra com segurança uma porta livre para o serviço ADB do perfil
   */
  private static async findFreeAdbPort(preferredPort?: number, profileId?: string): Promise<number> {
    if (preferredPort && preferredPort >= 1024 && preferredPort <= 65535) {
      if (await this.isAdbPortFree(preferredPort, profileId)) {
        return preferredPort;
      }
    }

    let base = this.baseAdbPort;
    if (profileId) {
      let hash = 0;
      for (let i = 0; i < profileId.length; i++) {
        hash = (hash * 31 + profileId.charCodeAt(i)) % 1000;
      }
      base = this.baseAdbPort + Math.abs(hash);
    }

    if (await this.isAdbPortFree(base, profileId)) {
      return base;
    }

    for (let p = this.baseAdbPort; p < this.baseAdbPort + 2000; p++) {
      if (await this.isAdbPortFree(p, profileId)) {
        return p;
      }
    }

    return this.baseAdbPort + Math.floor(Math.random() * 2000);
  }

  static async launchProfile(profile: Profile): Promise<{ success: boolean; error?: string; adbPort?: number }> {
    const profileId = profile.id;
    try {
      this.emitter.emit('status_changed', { profileId, status: 'launching' });

      const containerName = `geenjutsu-android-${profileId}`;
      const volumeName = `geenjutsu-android-data-${profileId}`;

      const stealthImage = await this.resolveStealthImage();

      // 1. Verifica se o container já existe no Docker e qual imagem utiliza
      const inspectCheck = await this.execAsync(`docker inspect --format '{{.State.Status}}|{{.Image}}' ${containerName}`);
      let containerExists = inspectCheck.code === 0;
      let [containerStatus, currentImageId] = containerExists ? inspectCheck.stdout.trim().split('|') : ['', ''];

      // Se o container já existe mas está com imagem de sistema desatualizada (ex: imagem antiga sem GApps)
      // Remove apenas a camada efêmera do container e o recria com a nova imagem, preservando 100% do volume /data
      if (containerExists) {
        const expectedImageCheck = await this.execAsync(`docker inspect --format '{{.Id}}' ${stealthImage}`);
        if (expectedImageCheck.code === 0 && currentImageId && currentImageId !== expectedImageCheck.stdout.trim()) {
          console.log(
            `[RedroidManager] Container ${containerName} está com imagem desatualizada (${currentImageId.slice(0, 19)} vs ${expectedImageCheck.stdout.trim().slice(0, 19)}). ` +
            `Atualizando para a nova imagem (${stealthImage}) preservando 100% dos dados do perfil no volume ${volumeName}...`
          );
          await this.execAsync(`docker rm -f ${containerName}`, 10000);
          containerExists = false;
        }
      }

      // Se o container já está RODANDO no Docker (ex: após reabrir a janela/aplicativo)
      if (containerExists && containerStatus === 'running') {
        console.log(`[RedroidManager] Container ${containerName} já está ativo no Docker. Vinculando sessão...`);
        const mappedPort = await this.getContainerMappedAdbPort(containerName);
        const resolvedPort = mappedPort || profile.adbPort || this.baseAdbPort;

        const runningInfo: RunningContainerInfo = {
          profileId,
          containerId: containerName,
          adbPort: resolvedPort,
          startedAt: Date.now(),
        };
        this.runningProfiles.set(profileId, runningInfo);

        await this.execAsync(`adb connect 127.0.0.1:${resolvedPort}`, 3000);
        for (let i = 0; i < 10; i++) {
          const st = await this.execAsync(`adb -s 127.0.0.1:${resolvedPort} get-state`, 2000);
          if (st.stdout.trim() === 'device') break;
          await new Promise(r => setTimeout(r, 400));
        }
        await this.spawnScrcpy(profile, resolvedPort, runningInfo);
        this.emitter.emit('status_changed', { profileId, status: 'running' });

        return { success: true, adbPort: resolvedPort };
      }

      // Se o container existe mas está PARADO (ex: após reiniciar o computador ou fechar o app)
      // Tenta iniciar com "docker start" mantendo o container e a porta originais intactos
      if (containerExists) {
        console.log(`[RedroidManager] Container ${containerName} encontrado em estado "${containerStatus}". Tentando iniciar com docker start...`);
        const mappedPort = await this.getContainerMappedAdbPort(containerName);

        let canStartDirectly = true;
        if (mappedPort) {
          const isPortFree = await this.isPortAvailable(mappedPort);
          if (!isPortFree) {
            console.warn(`[RedroidManager] Porta mapeada anterior (${mappedPort}) está ocupada no host por outro processo. Recriando container com porta livre...`);
            canStartDirectly = false;
          }
        }

        if (canStartDirectly) {
          let startRes = await this.execAsync(`docker start ${containerName}`, 15000);
          const startErr = startRes.stderr || startRes.stdout;
          if (startRes.code !== 0 && (
            startErr.includes('Unable to enable DNAT rule') ||
            startErr.includes('rule in chain DOCKER') ||
            startErr.includes('missing kernel module') ||
            startErr.includes('failed to set up container networking') ||
            startErr.includes('operation not supported') ||
            startErr.includes('network bridge') ||
            startErr.includes('veth')
          )) {
            console.warn(`[RedroidManager] Falha de rede/iptables no docker start. Auto-recuperando módulos de rede Linux...`);
            await this.recoverLinuxNetworkModules();
            await new Promise(r => setTimeout(r, 1000));
            startRes = await this.execAsync(`docker start ${containerName}`, 15000);
          }

          if (startRes.code === 0) {
            const activePort = await this.getContainerMappedAdbPort(containerName, true);
            if (activePort) {
              console.log(`[RedroidManager] Container ${containerName} iniciado com sucesso via docker start (Porta ADB: ${activePort}).`);

              try {
                const storeData = DataStore.read();
                const updated = (storeData.profiles || []).map((p: any) =>
                  p.id === profile.id ? { ...p, adbPort: activePort } : p
                );
                DataStore.write({ profiles: updated });
              } catch {}

              const runningInfo: RunningContainerInfo = {
                profileId,
                containerId: containerName,
                adbPort: activePort,
                startedAt: Date.now(),
              };
              this.runningProfiles.set(profileId, runningInfo);

              this.connectAdbAndLaunchDisplay(profile, activePort, runningInfo).catch(err => {
                console.error('[RedroidManager] Erro no boot/scrcpy:', err);
              });

              return { success: true, adbPort: activePort };
            } else {
              console.warn(`[RedroidManager] Container ${containerName} iniciou mas sem portas ativas na rede bridge do host. Recriando container com rede reconfigurada...`);
            }
          }

          console.warn(`[RedroidManager] docker start falhou (${startRes.stderr || startRes.stdout}). O container será recriado preservando o volume de dados.`);
        }

        // Se a porta estava ocupada ou o docker start falhou, remove APENAS o container para recriá-lo com porta livre.
        // O volume -v ${volumeName}:/data é mantido 100% intacto, preservando todos os dados e apps!
        await this.execAsync(`docker rm -f ${containerName}`, 10000);
        await new Promise(r => setTimeout(r, 400));
      }

      // Container precisa ser criado (primeira execução ou recriação por porta em conflito)
      let adbPort = await this.findFreeAdbPort(profile.adbPort, profileId);

      // Inicia proxy bridge se configurado no perfil
      let proxyForwarder: ProxyForwarder | undefined;
      const proxyConfig = profile.proxy;
      const hasProxy = proxyConfig && proxyConfig.type !== 'direct' && (proxyConfig.host || proxyConfig.ipDisplay);

      if (hasProxy) {
        try {
          const host = proxyConfig.host || (proxyConfig.ipDisplay ? proxyConfig.ipDisplay.split(':')[0] : '');
          const port = proxyConfig.port || (proxyConfig.ipDisplay ? proxyConfig.ipDisplay.split(':')[1] : '1080');
          proxyForwarder = await this.createLocalProxyBridge({
            type: proxyConfig.type || 'socks5',
            host,
            port,
            username: proxyConfig.username || '',
            password: proxyConfig.password || '',
          });
          console.log(`[RedroidManager] Proxy forwarder iniciado na porta local ${proxyForwarder.port} para upstream ${host}:${port} (${proxyConfig.type})`);
        } catch (err: any) {
          console.error('[RedroidManager] Falha ao iniciar proxy bridge local:', err);
        }
      }

      const width = profile.width || ANDROID_STEALTH_CONFIG.DEVICE.width;
      const height = profile.height || ANDROID_STEALTH_CONFIG.DEVICE.height;
      const dpi = profile.dpi || ANDROID_STEALTH_CONFIG.DEVICE.dpi;

      // Garante MAC Address autêntico Samsung exclusivo e determinístico por perfil
      let macAddress = profile.macAddress;
      if (!macAddress) {
        macAddress = generateSamsungMac(profileId);
        profile.macAddress = macAddress;
      }

      // Garante Serial Number oficial Samsung exclusivo por perfil
      let serialNumber = (profile as any).serialNumber || profile.device?.serialNumber;
      if (!serialNumber) {
        serialNumber = generateSamsungSerial(profileId);
        (profile as any).serialNumber = serialNumber;
      }

      // Garante Android ID único por perfil
      let androidId = profile.androidId;
      if (!androidId) {
        androidId = generateAndroidId(profileId);
        profile.androidId = androidId;
      }

      // Garante IMEI único com algoritmo Luhn por perfil
      let imei = (profile as any).imei || profile.device?.imei;
      if (!imei) {
        imei = generateLuhnImei('35407215');
        (profile as any).imei = imei;
      }

      // Sincroniza identificadores gerados e adbPort no DataStore
      try {
        const storeData = DataStore.read();
        const updated = (storeData.profiles || []).map((p: any) =>
          p.id === profile.id
            ? { ...p, macAddress, serialNumber, androidId, imei, adbPort }
            : p
        );
        DataStore.write({ profiles: updated });
      } catch {}

      // Configuração de GPU do host (utiliza aceleração nativa via render node do host ou software guest)
      const { args: gpuArgs, mountDri } = this.getGpuArgs();

      // Configuração de proxy transparente (secnetd) e de sistema
      const proxyBootArgs: string[] = [];
      if (proxyForwarder) {
        proxyBootArgs.push(
          'androidboot.redroid_net_proxy_type=static',
          'androidboot.redroid_net_proxy_host=172.17.0.1',
          `androidboot.redroid_net_proxy_port=${proxyForwarder.port}`,
          `androidboot.proxy_url=http://172.17.0.1:${proxyForwarder.port}`
        );
      } else if (hasProxy && proxyConfig) {
        const host = proxyConfig.host || (proxyConfig.ipDisplay ? proxyConfig.ipDisplay.split(':')[0] : '');
        const port = proxyConfig.port || (proxyConfig.ipDisplay ? proxyConfig.ipDisplay.split(':')[1] : '1080');
        const userPass = proxyConfig.username ? `${encodeURIComponent(proxyConfig.username)}:${encodeURIComponent(proxyConfig.password || '')}@` : '';
        const proto = (proxyConfig.type || 'socks5').toLowerCase();
        proxyBootArgs.push(`androidboot.proxy_url=${proto}://${userPass}${host}:${port}`);
      }

      const timezone = this.resolveTimezone(profile);

      // Identidade única injetada no container (recebida pelo device_init early)
      const customBootArgs = [
        `androidboot.custom_serial=${serialNumber}`,
        `androidboot.custom_android_id=${androidId}`,
        `androidboot.custom_imei=${imei}`,
        `androidboot.custom_timezone=${timezone}`,
      ];

      const driFlag = mountDri && fs.existsSync('/dev/dri') ? '--device /dev/dri:/dev/dri' : '';

      // Tenta executar docker run com retry em caso de porta ocupada inesperada
      let runResult: { stdout: string; stderr: string; code: number } = { stdout: '', stderr: '', code: 1 };
      let attempts = 0;
      const maxAttempts = 3;

      while (attempts < maxAttempts) {
        attempts++;

        const dockerCmd = [
          'docker run -d',
          `--name ${containerName}`,
          '--privileged',
          this.getDockerBinderFlags(),
          driFlag,
          `-v ${volumeName}:/data`,
          `-p ${adbPort}:5555`,
          `--mac-address ${macAddress}`,
          '--shm-size=1g',
          ...this.getCpuSetArgs(),
          stealthImage,
          `androidboot.redroid_width=${width}`,
          `androidboot.redroid_height=${height}`,
          `androidboot.redroid_dpi=${dpi}`,
          'androidboot.redroid_fps=120',
          ...gpuArgs,
          ...proxyBootArgs,
          ...customBootArgs,
        ].filter(Boolean).join(' ');

        console.log(`[RedroidManager] Tentativa ${attempts}: Iniciando container Android Stealth para "${profile.name}" (Porta ADB: ${adbPort})...`);
        runResult = await this.execAsync(dockerCmd);

        if (runResult.code === 0) {
          break;
        }

        const err = runResult.stderr || runResult.stdout;
        if (err.includes('address already in use') || err.includes('port is already allocated')) {
          console.warn(`[RedroidManager] Porta ${adbPort} estava ocupada inesperadamente (${err}). Alocando nova porta livre...`);
          await this.execAsync(`docker rm -f ${containerName}`, 5000);
          await new Promise(r => setTimeout(r, 400));
          adbPort = await this.findFreeAdbPort(adbPort + 1, profileId);
        } else if (
          err.includes('Unable to enable DNAT rule') ||
          err.includes('rule in chain DOCKER') ||
          err.includes('missing kernel module') ||
          err.includes('failed to set up container networking') ||
          err.includes('operation not supported') ||
          err.includes('network bridge') ||
          err.includes('veth')
        ) {
          console.warn(`[RedroidManager] Falha de rede/iptables detectada no Docker daemon. Executando auto-recuperação das regras de rede Linux...`);
          await this.execAsync(`docker rm -f ${containerName}`, 5000);
          await this.recoverLinuxNetworkModules();
          await new Promise(r => setTimeout(r, 1000));
        } else {
          break;
        }
      }

      if (runResult.code !== 0) {
        const errMsg = runResult.stderr || runResult.stdout || 'Falha ao iniciar container Android Stealth';
        console.error(`[RedroidManager] Erro no docker run para ${profile.name}:`, errMsg);
        if (proxyForwarder) proxyForwarder.close();
        this.emitter.emit('status_changed', { profileId, status: 'idle' });
        return {
          success: false,
          error: errMsg,
        };
      }

      const runningInfo: RunningContainerInfo = {
        profileId,
        containerId: containerName,
        adbPort,
        proxyForwarder,
        startedAt: Date.now(),
      };
      this.runningProfiles.set(profileId, runningInfo);
      this.emitter.emit('status_changed', { profileId, status: 'launching' });

      // Inicialização assíncrona ultra-rápida (3 a 5 segundos)
      this.connectAdbAndLaunchDisplay(profile, adbPort, runningInfo).catch(err => {
        console.error('[RedroidManager] Erro no boot/scrcpy:', err);
      });

      return { success: true, adbPort };
    } catch (err: any) {
      this.emitter.emit('status_changed', { profileId, status: 'idle' });
      return { success: false, error: err?.message || 'Erro inesperado ao iniciar perfil Android' };
    }
  }

  private static async connectAdbAndLaunchDisplay(
    profile: Profile,
    adbPort: number,
    info: RunningContainerInfo
  ): Promise<void> {
    const startedAt = Date.now();
    let booted = false;

    // 1. Aguarda sys.boot_completed=1 (com a imagem stealth agora leva apenas de 3 a 5 segundos)
    while (Date.now() - startedAt < 35000) {
      const { stdout: psCheck } = await this.execAsync(
        `docker ps --filter "name=${info.containerId}" --format "{{.ID}}"`,
        3000
      );
      if (!psCheck) {
        console.error(`[RedroidManager] Container ${info.containerId} encerrou inesperadamente.`);
        await this.cleanupFailedLaunch(profile.id, info);
        return;
      }

      const check = await this.execAsync(`docker exec ${info.containerId} getprop sys.boot_completed`, 2000);
      if (check.stdout.trim() === '1') {
        booted = true;
        break;
      }
      await new Promise(r => setTimeout(r, 400));
    }

    if (!booted) {
      console.error(`[RedroidManager] Android timeout no boot para ${profile.name}`);
      await this.cleanupFailedLaunch(profile.id, info);
      return;
    }

    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log(`[RedroidManager] Boot do Android Stealth concluído em ${elapsed}s para ${profile.name}!`);

    // 2. Injeta e autoriza a chave do host e assegura adbd ativo na porta 5555
    await this.injectAndAuthorizeAdbKey(info.containerId);

    // Aguarda o serviço adbd atingir estado 'running'
    for (let i = 0; i < 15; i++) {
      const adbSvcCheck = await this.execAsync(`docker exec ${info.containerId} getprop init.svc.adbd`, 1500);
      if (adbSvcCheck.stdout.trim() === 'running') break;
      await this.execAsync(`docker exec ${info.containerId} setprop ctl.start adbd`, 1000);
      await new Promise(r => setTimeout(r, 300));
    }

    // Desconecta qualquer socket ADB anterior pendente nessa porta
    await this.execAsync(`adb disconnect 127.0.0.1:${adbPort}`, 1500);
    await new Promise(r => setTimeout(r, 200));

    // 3. Conecta ADB via IPv4 127.0.0.1 e aguarda estado estritamente 'device'
    let adbReady = false;
    for (let i = 0; i < 20; i++) {
      await this.execAsync(`adb connect 127.0.0.1:${adbPort}`, 3000);
      const stateCheck = await this.execAsync(`adb -s 127.0.0.1:${adbPort} get-state`, 2000);
      const state = stateCheck.stdout.trim();
      if (state === 'device') {
        adbReady = true;
        break;
      }
      if (state === 'offline' || state === 'unauthorized') {
        await this.execAsync(`adb disconnect 127.0.0.1:${adbPort}`, 1000);
        await this.injectAndAuthorizeAdbKey(info.containerId);
        await new Promise(r => setTimeout(r, 600));
      } else {
        await this.execAsync(`docker exec ${info.containerId} setprop ctl.start adbd 2>/dev/null || true`, 1000);
        await new Promise(r => setTimeout(r, 400));
      }
    }

    if (!adbReady) {
      console.warn(`[RedroidManager] Tentativa final de redefinição de ADB para ${profile.name}...`);
      await this.execAsync(`adb disconnect 127.0.0.1:${adbPort}`, 1000);
      await this.injectAndAuthorizeAdbKey(info.containerId);
      await new Promise(r => setTimeout(r, 1000));
      await this.execAsync(`adb connect 127.0.0.1:${adbPort}`, 3000);
    }

    // 4. Fuso horário sincronizado
    const timezone = this.resolveTimezone(profile);
    await this.execAsync(`docker exec ${info.containerId} service call alarm 3 s16 ${timezone}`, 3000);

    // 5. Proxy de sistema sincronizado e proteção contra WebRTC STUN Leak
    const proxyValue = info.proxyForwarder ? `172.17.0.1:${info.proxyForwarder.port}` : ':0';
    await this.execAsync(`docker exec ${info.containerId} settings put global http_proxy ${proxyValue}`, 3000);
    if (info.proxyForwarder) {
      await this.applyWebRtcLeakProtection(info.containerId);
    }

    // 6. Garante android_id sincronizado
    await this.ensurePersistentAndroidId(profile, info.containerId);

    // 6.1 Injeta blindagem anti-detect única e persistente (Canvas, WebGL, WebGL Report, Visitor ID)
    await AndroidFingerprintService.injectStealthScript(info.containerId, profile);

    // 7. Aguarda o DisplayManager ter o display padrão (mDisplayId=0) pronto
    for (let i = 0; i < 20; i++) {
      const dispCheck = await this.execAsync(`adb -s 127.0.0.1:${adbPort} shell dumpsys display`, 2000);
      if (dispCheck.stdout.includes('mDisplayId=0')) break;
      await new Promise(r => setTimeout(r, 300));
    }

    // 8. Garante confirmação final de conectividade ADB antes de abrir scrcpy
    let readyForDisplay = false;
    for (let i = 0; i < 10; i++) {
      const finalState = await this.execAsync(`adb -s 127.0.0.1:${adbPort} get-state`, 2000);
      if (finalState.stdout.trim() === 'device') {
        readyForDisplay = true;
        break;
      }
      if (finalState.stdout.includes('unauthorized') || finalState.stdout.includes('offline')) {
        await this.execAsync(`adb disconnect 127.0.0.1:${adbPort}`, 1000);
        await this.execAsync(`docker exec ${info.containerId} setprop ctl.restart adbd`, 2000);
      }
      await this.execAsync(`adb connect 127.0.0.1:${adbPort}`, 3000);
      await new Promise(r => setTimeout(r, 600));
    }

    this.emitter.emit('status_changed', { profileId: profile.id, status: 'running' });
    if (readyForDisplay) {
      await this.spawnScrcpy(profile, adbPort, info);
    } else {
      console.warn(`[RedroidManager] ADB ainda não está em estado 'device' para ${profile.name}. O display scrcpy pode ser aberto via botão 'Tela'.`);
    }
  }

  private static resolveTimezone(profile: Profile): string {
    const byCountry: Record<string, string> = {
      BR: 'America/Sao_Paulo', US: 'America/New_York', PT: 'Europe/Lisbon', ES: 'Europe/Madrid',
      MX: 'America/Mexico_City', AR: 'America/Argentina/Buenos_Aires', CO: 'America/Bogota',
      GB: 'Europe/London', UK: 'Europe/London', DE: 'Europe/Berlin', FR: 'Europe/Paris',
      IT: 'Europe/Rome', CA: 'America/Toronto', JP: 'Asia/Tokyo', IN: 'Asia/Kolkata', AU: 'Australia/Sydney',
    };
    const country = profile.proxy?.type !== 'direct' ? profile.proxy?.countryCode?.toUpperCase() : undefined;
    if (country && byCountry[country]) return byCountry[country];
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Sao_Paulo';
    } catch {
      return 'America/Sao_Paulo';
    }
  }

  private static async cleanupFailedLaunch(profileId: string, info: RunningContainerInfo): Promise<void> {
    try {
      info.proxyForwarder?.close();
    } catch {}
    this.runningProfiles.delete(profileId);
    await this.execAsync(`docker stop -t 3 ${info.containerId}`, 15000);
    this.emitter.emit('status_changed', { profileId, status: 'idle' });
  }

  private static async ensurePersistentAndroidId(profile: Profile, containerId: string): Promise<string> {
    try {
      if (profile.androidId) {
        await this.execAsync(`docker exec ${containerId} settings put secure android_id ${profile.androidId}`, 5000);
        return profile.androidId;
      }

      const res = await this.execAsync(`docker exec ${containerId} settings get secure android_id`, 5000);
      const currentId = res.stdout.trim();
      if (currentId && currentId !== 'null' && currentId.length >= 8) {
        profile.androidId = currentId;
        const storeData = DataStore.read();
        const updatedProfiles = (storeData.profiles || []).map((p: Profile) =>
          p.id === profile.id ? { ...p, androidId: currentId } : p
        );
        DataStore.write({ profiles: updatedProfiles });
        return currentId;
      }
    } catch (err) {
      console.warn('[RedroidManager] Aviso ao persistir android_id:', err);
    }
    return '';
  }

  /**
   * Usa a GPU do host via Mesa quando disponível (AMD / Intel), garantindo fluidez e aceleração máxima de 60/120 FPS.
   * O nome da placa do PC é 100% mascarado (reportando Samsung Xclipse 920 nativo na imagem).
   * Em qualquer outro caso (Windows/WSL2/Nvidia/VM ou ausência de render node), força o modo 'guest' (SwiftShader).
   * O modo 'guest' elimina 100% dos riscos de tela preta causados por falha na inicialização da GPU pelo Redroid.
   */
  private static getGpuArgs(): { args: string[]; mountDri: boolean } {
    if (process.platform === 'linux') {
      try {
        const drm = '/sys/class/drm';
        if (fs.existsSync(drm) && fs.existsSync('/dev/dri')) {
          const nodes = fs.readdirSync(drm).filter(n => /^renderD\d+$/.test(n));
          for (const node of nodes) {
            const driDev = `/dev/dri/${node}`;
            if (!fs.existsSync(driDev)) continue;
            const vendorPath = path.join(drm, node, 'device', 'vendor');
            if (!fs.existsSync(vendorPath)) continue;
            const vendor = fs.readFileSync(vendorPath, 'utf8').trim().toLowerCase();
            // 0x1002 = AMD, 0x8086 = Intel
            if (vendor === '0x1002' || vendor === '0x8086') {
              return {
                args: ['androidboot.redroid_gpu_mode=host', `androidboot.redroid_gpu_node=${driDev}`],
                mountDri: true,
              };
            }
          }
        }
      } catch (err) {
        console.warn('[RedroidManager] Erro ao inspecionar nós DRI para aceleração de GPU:', err);
      }
    }
    // Fallback seguro: modo guest software evita tela preta em Windows/WSL2/Nvidia/VMs
    return {
      args: ['androidboot.redroid_gpu_mode=guest'],
      mountDri: false,
    };
  }

  /**
   * Restringe o container a no máximo 8 CPUs físicas. Isso faz com que
   * sched_getaffinity()/nproc()/Runtime.availableProcessors() enxerguem
   * exatamente os 8 núcleos do Exynos 2200, em vez dos núcleos do host.
   */
  private static getCpuSetArgs(): string[] {
    if (process.platform !== 'linux') return [];
    try {
      const online = fs.readFileSync('/sys/devices/system/cpu/online', 'utf8').trim();
      const cpus: number[] = [];
      for (const part of online.split(',')) {
        const [a, b] = part.split('-').map((v) => parseInt(v, 10));
        if (Number.isNaN(a)) continue;
        const end = Number.isNaN(b) ? a : b;
        for (let i = a; i <= end && cpus.length < 8; i++) cpus.push(i);
      }
      if (cpus.length >= 8) {
        return [`--cpuset-cpus=${cpus.slice(0, 8).join(',')}`];
      }
    } catch {}
    return [];
  }

  private static async applyWebRtcLeakProtection(containerId: string): Promise<void> {
    try {
      console.log(`[RedroidManager] Aplicando blindagem contra WebRTC STUN Leak no container ${containerId}...`);

      // 1. Configura diretiva de privacidade anti-leak para Chromium e Android System WebView
      await this.execAsync(
        `docker exec ${containerId} sh -c "` +
        `mkdir -p /data/local/tmp /data/data/com.android.webview 2>/dev/null; ` +
        `echo '--webrtc-ip-handling-policy=disable_non_proxied_udp' > /data/local/tmp/webview-command-line; ` +
        `echo '--webrtc-ip-handling-policy=disable_non_proxied_udp' > /data/local/tmp/chrome-command-line; ` +
        `chmod 666 /data/local/tmp/*-command-line 2>/dev/null; true"`
      );

      // 2. Regra de Firewall Iptables nativa no container: bloqueia tráfego UDP STUN direto
      await this.execAsync(
        `docker exec ${containerId} sh -c "` +
        `iptables -C OUTPUT -p udp --dport 3478 -j REJECT 2>/dev/null || iptables -I OUTPUT -p udp --dport 3478 -j REJECT; ` +
        `iptables -C OUTPUT -p udp --dport 19302 -j REJECT 2>/dev/null || iptables -I OUTPUT -p udp --dport 19302 -j REJECT; ` +
        `iptables -C OUTPUT -p udp --dport 5349 -j REJECT 2>/dev/null || iptables -I OUTPUT -p udp --dport 5349 -j REJECT; ` +
        `true"`
      );
      console.log(`[RedroidManager] WebRTC STUN Leak Protection ativa com sucesso no container ${containerId}.`);
    } catch (err) {
      console.warn('[RedroidManager] Aviso ao aplicar proteção WebRTC leak:', err);
    }
  }

  private static async spawnScrcpy(
    profile: Profile,
    adbPort: number,
    info?: RunningContainerInfo
  ): Promise<{ success: boolean; error?: string }> {
    if (info?.scrcpyProcess && !info.scrcpyProcess.killed) {
      console.log(`[RedroidManager] Display scrcpy já está aberto para "${profile.name}".`);
      return { success: true };
    }

    const isWin = process.platform === 'win32';
    const scrcpyCmd = isWin ? 'where scrcpy' : 'which scrcpy';
    const scrcpyCheck = await this.execAsync(scrcpyCmd);
    if (scrcpyCheck.code !== 0) {
      console.warn('[RedroidManager] scrcpy não encontrado no PATH do sistema.');
      return { success: false, error: 'scrcpy não instalado no sistema. Instale nas dependências do Android.' };
    }

    try {
      console.log(`[RedroidManager] Abrindo display scrcpy para "${profile.name}" (porta: ${adbPort})...`);
      const scrcpyArgs = [
        '-s', `127.0.0.1:${adbPort}`,
        `--window-title=Geenjutsu — ${profile.name}`,
        '--stay-awake',
        '-m', '1920',
        '--max-fps', '60',
      ];

      const scrcpy = spawn('scrcpy', scrcpyArgs, {
        detached: true,
        env: {
          ...process.env,
          ...(isWin
            ? {}
            : {
                DISPLAY: process.env.DISPLAY || ':1',
                WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY || 'wayland-1',
                XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() || 1000}`,
              }),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      scrcpy.stdout?.on('data', data => {
        console.log(`[scrcpy ${profile.name}]`, data.toString().trim());
      });

      scrcpy.stderr?.on('data', data => {
        console.warn(`[scrcpy ${profile.name} err]`, data.toString().trim());
      });

      scrcpy.on('error', err => {
        console.error(`[scrcpy ${profile.name}] Erro ao iniciar processo scrcpy:`, err);
      });

      scrcpy.on('exit', (code, signal) => {
        console.log(`[scrcpy ${profile.name}] scrcpy finalizado com código ${code} (${signal || 'normal'})`);
        if (info) {
          info.scrcpyProcess = undefined;
        }
      });

      scrcpy.unref();

      if (info) {
        info.scrcpyProcess = scrcpy;
      }
      return { success: true };
    } catch (err: any) {
      console.error('[RedroidManager] Exceção ao abrir scrcpy:', err);
      return { success: false, error: err?.message || 'Falha ao executar scrcpy' };
    }
  }

  static async openScreen(profile: Profile): Promise<{ success: boolean; error?: string }> {
    const containerName = `geenjutsu-android-${profile.id}`;

    // 1. Verifica se o container está rodando no Docker
    const inspectCheck = await this.execAsync(`docker inspect --format '{{.State.Running}}' ${containerName}`, 3000);
    const isRunning = inspectCheck.stdout.trim() === 'true';

    // Se não estiver rodando (ou não existir), dispara launchProfile que inicia o container e abre o display
    if (!isRunning) {
      console.log(`[RedroidManager] Container ${containerName} não está ativo ao abrir tela. Inicializando perfil ${profile.name}...`);
      const launchRes = await this.launchProfile(profile);
      return { success: launchRes.success, error: launchRes.error };
    }

    let running = this.runningProfiles.get(profile.id);
    let adbPort = running?.adbPort;
    if (!adbPort) {
      const mappedPort = await this.getContainerMappedAdbPort(containerName);
      adbPort = mappedPort || profile.adbPort || 55550;
    }

    // Se scrcpy já estiver ativo para este perfil, não duplica a janela
    if (running?.scrcpyProcess && !running.scrcpyProcess.killed) {
      console.log(`[RedroidManager] scrcpy já está ativo para "${profile.name}".`);
      return { success: true };
    }

    // Garante adbkey.pub e configurações ativas no container
    await this.injectAndAuthorizeAdbKey(containerName);

    // Desconecta qualquer socket ADB anterior pendente nessa porta
    await this.execAsync(`adb disconnect 127.0.0.1:${adbPort}`, 1500);

    // Conecta ADB e aguarda confirmação explícita de estado 'device'
    let readyForDisplay = false;
    for (let i = 0; i < 15; i++) {
      await this.execAsync(`adb connect 127.0.0.1:${adbPort}`, 3000);
      const finalState = await this.execAsync(`adb -s 127.0.0.1:${adbPort} get-state`, 2000);
      if (finalState.stdout.trim() === 'device') {
        readyForDisplay = true;
        break;
      }
      if (finalState.stdout.includes('unauthorized') || finalState.stdout.includes('offline')) {
        await this.execAsync(`adb disconnect 127.0.0.1:${adbPort}`, 1000);
        await this.injectAndAuthorizeAdbKey(containerName);
        await new Promise(r => setTimeout(r, 600));
      } else {
        await this.execAsync(`docker exec ${containerName} setprop ctl.start adbd 2>/dev/null || true`, 1000);
        await new Promise(r => setTimeout(r, 400));
      }
    }

    if (!readyForDisplay) {
      return {
        success: false,
        error: `O Android (${profile.name}) ainda está inicializando na porta ${adbPort}. Aguarde alguns instantes e tente novamente.`,
      };
    }

    return await this.spawnScrcpy(profile, adbPort, running);
  }

  static async installAppPackage(profileId: string, filePath: string): Promise<{ success: boolean; error?: string; message?: string }> {
    const running = this.runningProfiles.get(profileId);
    let adbPort = running?.adbPort;
    if (!adbPort) {
      const data = DataStore.read();
      const profile = (data.profiles || []).find((p: any) => p.id === profileId);
      adbPort = profile?.adbPort || 55550;
    }

    if (!fs.existsSync(filePath)) {
      return { success: false, error: 'Arquivo do pacote não encontrado no caminho especificado.' };
    }

    await this.execAsync(`adb connect 127.0.0.1:${adbPort}`);
    const ext = path.extname(filePath).toLowerCase();

    if (ext === '.apk') {
      console.log(`[RedroidManager] Instalando APK em 127.0.0.1:${adbPort}: ${filePath}`);
      let res = await this.execAsync(`adb -s 127.0.0.1:${adbPort} install -r -d -g -i com.android.vending --abi arm64-v8a "${filePath}"`, 180000);
      if (res.stdout.includes('Success')) {
        return { success: true, message: 'APK instalado com sucesso no Android!' };
      }
      console.warn(`[RedroidManager] Tentando instalação padrão do APK...`);
      res = await this.execAsync(`adb -s 127.0.0.1:${adbPort} install -r -d -g -i com.android.vending "${filePath}"`, 180000);
      if (res.stdout.includes('Success')) {
        return { success: true, message: 'APK instalado com sucesso no Android!' };
      }
      return { success: false, error: res.stderr || res.stdout || 'Falha ao instalar APK' };
    }

    if (ext === '.xapk') {
      console.log(`[RedroidManager] Processando XAPK em 127.0.0.1:${adbPort}: ${filePath}`);
      const tmpDir = path.join('/tmp', `geenjutsu-xapk-${Date.now()}`);
      fs.mkdirSync(tmpDir, { recursive: true });

      try {
        const unzipRes = await this.execAsync(`unzip -q -o "${filePath}" -d "${tmpDir}"`, 60000);
        if (unzipRes.code !== 0) {
          return { success: false, error: 'Falha ao descompactar pacote XAPK.' };
        }

        const obbDir = path.join(tmpDir, 'Android', 'obb');
        if (fs.existsSync(obbDir)) {
          console.log(`[RedroidManager] Enviando dados OBB para o Android...`);
          await this.execAsync(`adb -s 127.0.0.1:${adbPort} push "${obbDir}/." /sdcard/Android/obb/`, 120000);
        }

        const findFiles = (dir: string): string[] => {
          let results: string[] = [];
          const list = fs.readdirSync(dir);
          for (const file of list) {
            const full = path.join(dir, file);
            const stat = fs.statSync(full);
            if (stat.isDirectory()) {
              results = results.concat(findFiles(full));
            } else if (file.toLowerCase().endsWith('.apk')) {
              results.push(full);
            }
          }
          return results;
        };

        const apks = findFiles(tmpDir);
        if (apks.length === 0) {
          return { success: false, error: 'Nenhum arquivo APK encontrado dentro do XAPK.' };
        }

        if (apks.length === 1) {
          let res = await this.execAsync(`adb -s 127.0.0.1:${adbPort} install -r -d -g -i com.android.vending --abi arm64-v8a "${apks[0]}"`, 180000);
          if (res.stdout.includes('Success')) {
            return { success: true, message: 'XAPK instalado com sucesso no Android!' };
          }
          res = await this.execAsync(`adb -s 127.0.0.1:${adbPort} install -r -d -g -i com.android.vending "${apks[0]}"`, 180000);
          if (res.stdout.includes('Success')) {
            return { success: true, message: 'XAPK instalado com sucesso no Android!' };
          }
          return { success: false, error: res.stderr || res.stdout || 'Falha ao instalar APK do pacote XAPK.' };
        }

        const apkArgs = apks.map(a => `"${a}"`).join(' ');
        let res = await this.execAsync(`adb -s 127.0.0.1:${adbPort} install-multiple -r -d -g -i com.android.vending --abi arm64-v8a ${apkArgs}`, 180000);
        if (res.stdout.includes('Success')) {
          return { success: true, message: 'XAPK (Split APKs) instalado com sucesso no Android!' };
        }
        res = await this.execAsync(`adb -s 127.0.0.1:${adbPort} install-multiple -r -d -g -i com.android.vending ${apkArgs}`, 180000);
        if (res.stdout.includes('Success')) {
          return { success: true, message: 'XAPK (Split APKs) instalado com sucesso no Android!' };
        }
        return { success: false, error: res.stderr || res.stdout || 'Falha ao instalar Split APKs.' };
      } finally {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {}
      }
    }

    return { success: false, error: 'Formato não suportado. Selecione um arquivo .apk ou .xapk' };
  }

  static async downloadAndInstallApp(
    profileId: string,
    downloadUrl: string,
    appName: string,
    onProgress?: (data: {
      stage: 'downloading' | 'installing' | 'completed' | 'error';
      progress?: number;
      received?: number;
      total?: number;
      error?: string;
      message?: string;
    }) => void
  ): Promise<{ success: boolean; message?: string; error?: string }> {
    let tempFilePath = '';
    try {
      onProgress?.({ stage: 'downloading', progress: 0 });
      console.log(`[RedroidManager] Baixando APK/XAPK para ${appName}: ${downloadUrl}`);
      const res = await electronNet.fetch(downloadUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': '*/*',
        },
      });

      if (!res.ok) {
        throw new Error(`Falha ao conectar no servidor de download (HTTP ${res.status}): ${res.statusText}`);
      }

      let filename = '';
      const disposition = res.headers.get('content-disposition');
      if (disposition) {
        const match = disposition.match(/filename\*?=['"]?(?:UTF-\d['"]*)?([^;\r\n"']*)['"]?/i);
        if (match && match[1]) {
          try {
            filename = decodeURIComponent(match[1].replace(/\+/g, ' '));
          } catch {
            filename = match[1];
          }
        }
      }

      const isXapk = filename.toLowerCase().endsWith('.xapk') || downloadUrl.toLowerCase().includes('.xapk');
      const ext = isXapk ? '.xapk' : '.apk';
      const safePrefix = appName.toLowerCase().replace(/[^a-z0-9]/g, '_');
      tempFilePath = path.join(os.tmpdir(), `geenjutsu_${safePrefix}_${Date.now()}${ext}`);

      const totalBytes = Number(res.headers.get('content-length')) || 0;
      let receivedBytes = 0;
      const fileStream = fs.createWriteStream(tempFilePath);

      if (res.body) {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          receivedBytes += value.length;
          fileStream.write(Buffer.from(value));
          if (totalBytes > 0 && onProgress) {
            const progress = Math.min(99, Math.round((receivedBytes / totalBytes) * 100));
            onProgress({ stage: 'downloading', progress, received: receivedBytes, total: totalBytes });
          }
        }
      }

      await new Promise<void>((resolve, reject) => {
        fileStream.end((err?: any) => {
          if (err) reject(err);
          else resolve();
        });
      });

      console.log(`[RedroidManager] Download de ${appName} concluído (${receivedBytes} bytes). Instalando no Android...`);
      onProgress?.({ stage: 'installing', progress: 100 });

      const result = await this.withInstallLock(profileId, async () => {
        return await this.installAppPackage(profileId, tempFilePath);
      });

      if (result.success) {
        onProgress?.({ stage: 'completed', message: result.message || `${appName} instalado com sucesso!` });
      } else {
        onProgress?.({ stage: 'error', error: result.error || 'Falha ao instalar o pacote' });
      }

      return result;
    } catch (err: any) {
      console.error(`[RedroidManager] Erro no download/instalação de ${appName}:`, err);
      const errMsg = err?.message || 'Erro inesperado durante o download ou instalação';
      onProgress?.({ stage: 'error', error: errMsg });
      return { success: false, error: errMsg };
    } finally {
      if (tempFilePath) {
        try {
          if (fs.existsSync(tempFilePath)) {
            fs.unlinkSync(tempFilePath);
          }
        } catch {}
      }
    }
  }

  static async openAppInStore(profileId: string, packageName?: string): Promise<{ success: boolean; error?: string }> {
    const running = this.runningProfiles.get(profileId);
    let adbPort = running?.adbPort;
    if (!adbPort) {
      const data = DataStore.read();
      const profile = (data.profiles || []).find((p: any) => p.id === profileId);
      adbPort = profile?.adbPort || 55550;
    }

    try {
      await this.execAsync(`adb connect 127.0.0.1:${adbPort}`);

      if (packageName) {
        await this.execAsync(`adb -s 127.0.0.1:${adbPort} shell am start -a android.intent.action.VIEW -d "market://details?id=${packageName}"`);
      } else {
        await this.execAsync(`adb -s 127.0.0.1:${adbPort} shell monkey -p com.aurora.store 1`);
      }

      const data = DataStore.read();
      const profile = (data.profiles || []).find((p: any) => p.id === profileId);
      if (profile) {
        await this.openScreen(profile);
      }

      return { success: true };
    } catch (err: any) {
      console.error('[RedroidManager] Erro ao abrir Aurora Store:', err);
      return { success: false, error: err?.message || 'Erro ao abrir Aurora Store no Android' };
    }
  }

  static async stopProfile(profileId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const containerName = `geenjutsu-android-${profileId}`;
      const running = this.runningProfiles.get(profileId);

      if (running?.scrcpyProcess) {
        try {
          running.scrcpyProcess.kill();
        } catch {}
      }

      if (running?.proxyForwarder) {
        try {
          running.proxyForwarder.close();
        } catch {}
      }

      const mappedPort = await this.getContainerMappedAdbPort(containerName);
      const portToDisconnect = running?.adbPort || mappedPort;
      if (portToDisconnect) {
        try {
          await this.execAsync(`adb disconnect 127.0.0.1:${portToDisconnect}`, 2000);
        } catch {}
      }

      this.runningProfiles.delete(profileId);
      this.emitter.emit('status_changed', { profileId, status: 'idle' });

      const stopResult = await this.execAsync(`docker stop ${containerName}`);
      return { success: stopResult.code === 0 };
    } catch (err: any) {
      this.emitter.emit('status_changed', { profileId, status: 'idle' });
      return { success: false, error: err?.message };
    }
  }

  /**
   * Exclui em definitivo o container e o volume Docker /data
   * SOMENTE deve ser chamado quando o usuário explicitamente confirmar a exclusão na lixeira.
   */
  static async deleteProfile(profileId: string): Promise<boolean> {
    try {
      console.log(`[RedroidManager] Excluindo perfil ${profileId} definitivamente (container e volume)...`);
      const containerName = `geenjutsu-android-${profileId}`;
      const volumeName = `geenjutsu-android-data-${profileId}`;

      const running = this.runningProfiles.get(profileId);
      if (running?.scrcpyProcess) {
        try { running.scrcpyProcess.kill(); } catch {}
      }
      if (running?.proxyForwarder) {
        try { running.proxyForwarder.close(); } catch {}
      }

      const mappedPort = await this.getContainerMappedAdbPort(containerName);
      const portToDisconnect = running?.adbPort || mappedPort;
      if (portToDisconnect) {
        try { await this.execAsync(`adb disconnect 127.0.0.1:${portToDisconnect}`, 2000); } catch {}
      }

      this.runningProfiles.delete(profileId);
      this.emitter.emit('status_changed', { profileId, status: 'idle' });

      // Remove o container do Docker
      await this.execAsync(`docker rm -f ${containerName}`, 15000);

      // Remove o volume de dados definitivo (/data)
      const volRes = await this.execAsync(`docker volume rm -f ${volumeName}`, 15000);
      console.log(`[RedroidManager] Volume de dados ${volumeName} removido: code=${volRes.code}`);

      return true;
    } catch (err) {
      console.error(`[RedroidManager] Erro ao excluir perfil ${profileId}:`, err);
      return false;
    }
  }

  private static createLocalProxyBridge(upstream: {
    type: string;
    host: string;
    port: string | number;
    username?: string;
    password?: string;
  }): Promise<ProxyForwarder> {
    return new Promise((resolve, reject) => {
      const proto = (upstream.type || 'socks5').toLowerCase();
      const isSocks = proto === 'socks5' || proto === 'socks4';
      const socksType = proto === 'socks4' ? 4 : 5;
      const upstreamPort = parseInt(String(upstream.port), 10);
      const authHeader = upstream.username
        ? Buffer.from(`${upstream.username}:${upstream.password || ''}`).toString('base64')
        : null;

      const server = http.createServer((clientReq, clientRes) => {
        let targetUrl: URL;
        try {
          targetUrl = new URL(clientReq.url || '');
        } catch {
          targetUrl = new URL('http://' + (clientReq.headers.host || 'localhost') + clientReq.url);
        }
        const targetHost = targetUrl.hostname;
        const targetPort = parseInt(targetUrl.port || '80', 10);

        if (isSocks) {
          SocksClient.createConnection({
            proxy: {
              ipaddress: upstream.host,
              port: upstreamPort,
              type: socksType,
              userId: upstream.username || '',
              password: upstream.password || '',
            },
            command: 'connect',
            destination: { host: targetHost, port: targetPort },
          })
            .then((info) => {
              const upstreamReq = http.request(
                {
                  host: targetHost,
                  port: targetPort,
                  path: targetUrl.pathname + targetUrl.search,
                  method: clientReq.method,
                  headers: clientReq.headers,
                  createConnection: () => info.socket,
                },
                (upstreamRes) => {
                  clientRes.writeHead(upstreamRes.statusCode || 200, upstreamRes.headers);
                  upstreamRes.pipe(clientRes);
                }
              );
              upstreamReq.on('error', () => {
                try {
                  clientRes.writeHead(502);
                  clientRes.end();
                } catch {}
              });
              clientReq.pipe(upstreamReq);
            })
            .catch((err) => {
              try {
                clientRes.writeHead(502);
                clientRes.end('Proxy Error: ' + err.message);
              } catch {}
            });
        } else {
          const headers = { ...clientReq.headers };
          if (authHeader) headers['proxy-authorization'] = 'Basic ' + authHeader;
          const upstreamReq = http.request(
            {
              host: upstream.host,
              port: upstreamPort,
              path: clientReq.url,
              method: clientReq.method,
              headers,
            },
            (upstreamRes) => {
              clientRes.writeHead(upstreamRes.statusCode || 200, upstreamRes.headers);
              upstreamRes.pipe(clientRes);
            }
          );
          upstreamReq.on('error', () => {
            try {
              clientRes.writeHead(502);
              clientRes.end();
            } catch {}
          });
          clientReq.pipe(upstreamReq);
        }
      });

      server.on('clientError', (_err, socket) => {
        try {
          socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
        } catch {}
      });

      server.on('connect', (clientReq, clientSocket, head) => {
        const parts = (clientReq.url || '').split(':');
        const targetHost = parts[0];
        const targetPort = parseInt(parts[1] || '443', 10);

        clientSocket.on('error', () => {
          try { clientSocket.destroy(); } catch {}
        });

        if (isSocks) {
          SocksClient.createConnection({
            proxy: {
              ipaddress: upstream.host,
              port: upstreamPort,
              type: socksType,
              userId: upstream.username || '',
              password: upstream.password || '',
            },
            command: 'connect',
            destination: { host: targetHost, port: targetPort },
          })
            .then((info) => {
              info.socket.on('error', () => {
                try {
                  info.socket.destroy();
                  clientSocket.destroy();
                } catch {}
              });
              clientSocket.on('error', () => {
                try {
                  clientSocket.destroy();
                  info.socket.destroy();
                } catch {}
              });

              clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
              if (head && head.length > 0) info.socket.write(head);
              info.socket.pipe(clientSocket);
              clientSocket.pipe(info.socket);
            })
            .catch(() => {
              try {
                clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
                clientSocket.end();
                clientSocket.destroy();
              } catch {}
            });
        } else {
          const proxySocket = net.connect(upstreamPort, upstream.host, () => {
            proxySocket.on('error', () => {
              try {
                proxySocket.destroy();
                clientSocket.destroy();
              } catch {}
            });
            clientSocket.on('error', () => {
              try {
                clientSocket.destroy();
                proxySocket.destroy();
              } catch {}
            });

            let connectMsg = `CONNECT ${clientReq.url} HTTP/1.1\r\nHost: ${clientReq.url}\r\n`;
            if (authHeader) connectMsg += `Proxy-Authorization: Basic ${authHeader}\r\n`;
            connectMsg += '\r\n';
            proxySocket.write(connectMsg);
            if (head && head.length > 0) proxySocket.write(head);
            proxySocket.pipe(clientSocket);
            clientSocket.pipe(proxySocket);
          });
          proxySocket.on('error', () => {
            try {
              clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
              clientSocket.end();
              clientSocket.destroy();
            } catch {}
          });
        }
      });

      server.listen(0, '172.17.0.1', () => {
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        resolve({
          port,
          close: () => {
            try {
              server.close();
            } catch {}
          },
        });
      });

      server.on('error', reject);
    });
  }

  static async closeAll(): Promise<void> {
    console.log('[RedroidManager] Encerrando todas as instâncias Android, processos scrcpy e conexões ADB...');

    const runningIds = Array.from(this.runningProfiles.keys());
    await Promise.allSettled(runningIds.map(id => this.stopProfile(id)));

    try {
      const { stdout } = await this.execAsync(
        'docker ps -q --filter "name=geenjutsu-android-"',
        5000
      );
      if (stdout && stdout.trim()) {
        const containerIds = stdout.trim().split(/\s+/).join(' ');
        console.log(`[RedroidManager] Parando containers Docker remanescentes: ${containerIds}`);
        await this.execAsync(`docker stop -t 3 ${containerIds}`, 12000);
      }
    } catch (err) {
      console.warn('[RedroidManager] Aviso ao parar containers remanescentes:', err);
    }

    try {
      await this.execAsync('adb disconnect', 4000);
    } catch {}

    console.log('[RedroidManager] Todos os emuladores Android foram finalizados com sucesso.');
  }
}
