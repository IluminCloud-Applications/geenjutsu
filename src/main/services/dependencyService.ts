import { exec, spawn, execSync } from 'child_process';
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import { DependencyId, DependencyItem, SystemDiagnosticResult } from '../../types';
import { ANDROID_STEALTH_CONFIG } from '../../shared/androidConfig';

class DependencyEventEmitter extends EventEmitter {}

export class DependencyService {
  private static emitter = new DependencyEventEmitter();

  static on(event: 'log', listener: (log: string) => void) {
    this.emitter.on(event, listener);
  }

  /**
   * Recarrega o PATH do sistema no Windows a partir do Registro e diretórios conhecidos
   * para que novos binários instalados (adb, scrcpy, docker) sejam detectados sem reiniciar o app.
   */
  private static refreshWindowsPath(): void {
    if (process.platform !== 'win32') return;
    try {
      const regMachine = execSync(
        'reg query "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment" /v Path',
        { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }
      );
      const regUser = execSync(
        'reg query "HKCU\\Environment" /v Path',
        { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }
      );
      const mMatch = regMachine.match(/REG_\w+\s+(.*)/);
      const uMatch = regUser.match(/REG_\w+\s+(.*)/);
      const machinePath = mMatch ? mMatch[1].trim() : '';
      const userPath = uMatch ? uMatch[1].trim() : '';

      const localAppData = process.env.LOCALAPPDATA || '';
      const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
      const knownDirs = [
        path.join(programFiles, 'scrcpy'),
        path.join(programFiles, 'platform-tools'),
        'C:\\ProgramData\\chocolatey\\bin',
        path.join(localAppData, 'Programs', 'scrcpy'),
        path.join(localAppData, 'Android', 'Sdk', 'platform-tools'),
        path.join(localAppData, 'Microsoft', 'WinGet', 'Packages'),
      ].filter(d => fs.existsSync(d));

      const combined = [userPath, machinePath, ...knownDirs, process.env.PATH || ''].filter(Boolean).join(';');
      const unique = Array.from(new Set(combined.split(';'))).filter(Boolean).join(';');
      process.env.PATH = unique;
    } catch {}
  }

  private static execAsync(command: string, timeoutMs = 60000): Promise<{ stdout: string; stderr: string; code: number }> {
    return new Promise((resolve) => {
      const isLinux = process.platform === 'linux';
      const hasDockerSock = isLinux && fs.existsSync('/var/run/docker.sock');
      exec(command, {
        timeout: timeoutMs,
        env: {
          ...process.env,
          ...(process.platform === 'win32' ? { WSL_UTF8: '1' } : {}),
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

  static async checkAll(): Promise<SystemDiagnosticResult> {
    const os = process.platform as 'linux' | 'win32' | 'darwin';
    const isWindows = os === 'win32';
    const isLinux = os === 'linux';

    if (isWindows) {
      this.refreshWindowsPath();
    }

    // 0. WSL Check on Windows
    let wslItem: DependencyItem | null = null;
    let wslInstalled = false;
    if (isWindows) {
      const wslCheck = await this.execAsync('wsl --status');
      wslInstalled = wslCheck.code === 0;
      wslItem = {
        id: 'wsl',
        name: 'Subsistema Windows para Linux (WSL2)',
        description: 'Camada de virtualização necessária para executar containers Linux no Windows.',
        status: wslInstalled ? 'ok' : 'missing',
        version: wslInstalled ? 'WSL2 Ativo' : undefined,
        required: true,
        actionLabel: wslInstalled ? undefined : 'Instalar WSL2',
      };
    }

    // 1. Docker check
    const dockerResult = await this.checkDocker();

    // 2. Binder module check
    const binderResult = await this.checkBinder(os);

    // 3. Redroid image check
    const redroidResult = await this.checkRedroidImage();

    // 4. ADB check
    const adbResult = await this.checkAdb();

    // 5. scrcpy check
    const scrcpyResult = await this.checkScrcpy();

    const items: Record<DependencyId, DependencyItem> = {
      docker: dockerResult,
      binder: binderResult,
      redroid: redroidResult,
      adb: adbResult,
      scrcpy: scrcpyResult,
    } as any;

    if (wslItem) {
      items.wsl = wslItem;
    }

    const allOk = Object.values(items).every(item => item.status === 'ok');

    let kernel = '';
    try {
      const uname = await this.execAsync('uname -r');
      kernel = uname.stdout || 'N/A';
    } catch {
      kernel = 'N/A';
    }

    return {
      os,
      platformName: isLinux ? 'Linux Nativo' : isWindows ? 'Windows' : 'macOS',
      kernel,
      allOk,
      isWindows,
      isLinux,
      wslInstalled,
      items,
      lastCheckedAt: Date.now(),
    };
  }

  private static async checkDocker(): Promise<DependencyItem> {
    const item: DependencyItem = {
      id: 'docker',
      name: 'Docker Engine',
      description: 'Runtime de containers para execução dos aparelhos Android.',
      status: 'missing',
      required: true,
      actionLabel: 'Instalar Docker',
    };

    const versionCheck = await this.execAsync('docker --version');
    if (versionCheck.code !== 0) {
      item.status = 'missing';
      item.error = 'Docker não encontrado no sistema.';
      return item;
    }

    const infoCheck = await this.execAsync("docker info --format '{{.ServerVersion}}'");
    if (infoCheck.code === 0 && infoCheck.stdout) {
      item.status = 'ok';
      item.version = infoCheck.stdout;
      item.actionLabel = undefined;

      // No Linux, valida e auto-repara se os módulos de rede (veth para bridge, netfilter para DNAT) estão ativos
      if (process.platform === 'linux') {
        const lsmod = await this.execAsync('lsmod');
        const hasNetworkModules = lsmod.stdout.includes('veth') && (lsmod.stdout.includes('xt_tcpudp') || lsmod.stdout.includes('iptable_nat'));
        if (!hasNetworkModules) {
          await this.execAsync(
            'modprobe veth xt_tcpudp iptable_nat xt_nat nf_nat br_netfilter 2>/dev/null || ' +
            'sudo -n modprobe veth xt_tcpudp iptable_nat xt_nat nf_nat br_netfilter 2>/dev/null || true'
          );
        }
      }
    } else {
      item.status = 'outdated';
      item.version = versionCheck.stdout;
      item.error = 'Daemon do Docker não está rodando ou requer permissão de usuário.';
      item.actionLabel = 'Iniciar Serviço';
    }

    return item;
  }

  private static readonly WSL_INTERNAL_DISTROS = new Set([
    'docker-desktop',
    'docker-desktop-data',
  ]);

  /**
   * Identifica uma distribuição Linux real no WSL2 (ignorando distros internas do Docker Desktop)
   * e informa se a distribuição padrão atual do WSL está apontando para o Docker Desktop.
   */
  private static async getTargetWslDistro(): Promise<{ distro: string | null; defaultIsDocker: boolean }> {
    const listRes = await this.execAsync('wsl -l -q', 15000);
    if (listRes.code !== 0 || !listRes.stdout) {
      return { distro: null, defaultIsDocker: false };
    }

    const distros = listRes.stdout
      .replace(/\0/g, '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    if (distros.length === 0) {
      return { distro: null, defaultIsDocker: false };
    }

    const defaultIsDocker = this.WSL_INTERNAL_DISTROS.has(distros[0].toLowerCase());
    const realDistros = distros.filter((d) => !this.WSL_INTERNAL_DISTROS.has(d.toLowerCase()));

    if (realDistros.length === 0) {
      return { distro: null, defaultIsDocker };
    }

    const ubuntu = realDistros.find((d) => d.toLowerCase().startsWith('ubuntu'));
    return { distro: ubuntu || realDistros[0], defaultIsDocker };
  }

  private static async checkBinder(os: string): Promise<DependencyItem> {
    const item: DependencyItem = {
      id: 'binder',
      name: 'Módulo Binder (Kernel IPC)',
      description: 'Módulo de comunicação entre processos do Android (binder_linux / binderfs).',
      status: 'missing',
      required: true,
      actionLabel: 'Carregar Módulo',
    };

    if (os === 'linux') {
      let hasBinderfsNode = false;
      try {
        hasBinderfsNode = fs.existsSync('/dev/binderfs/binder') || (fs.existsSync('/dev/binderfs') && fs.readdirSync('/dev/binderfs').length > 0);
      } catch {}
      const hasBinder = fs.existsSync('/dev/binder');
      const lsmod = await this.execAsync('lsmod | grep -i binder');

      if (hasBinder || hasBinderfsNode || lsmod.stdout.includes('binder')) {
        item.status = 'ok';
        item.version = hasBinder ? '/dev/binder' : '/dev/binderfs';
        item.actionLabel = undefined;
      } else {
        const procFs = await this.execAsync('cat /proc/filesystems | grep -w binder');
        if (procFs.code === 0 && procFs.stdout.includes('binder')) {
          item.status = 'outdated';
          item.version = 'Embutido no Kernel';
          item.error = 'Binder nativo no kernel, necessita apenas montar /dev/binderfs.';
          item.actionLabel = 'Montar BinderFS';
        } else {
          item.status = 'missing';
          item.error = 'Módulo binder_linux ou binderfs não ativo.';
          item.actionLabel = 'Ativar Binder';
        }
      }
    } else if (os === 'win32') {
      const wsl = await this.execAsync('wsl --status', 20000);
      if (wsl.code === 0) {
        const { distro } = await this.getTargetWslDistro();
        if (!distro) {
          item.status = 'missing';
          item.version = 'Sem Distro Linux';
          item.error = 'WSL2 ativo, mas nenhuma distro Linux (ex: Ubuntu) foi encontrada além do Docker Desktop.';
          item.actionLabel = 'Instalar Kernel Binder';
          return item;
        }

        // Valida se o kernel do WSL2 possui os nós do Binder disponíveis ou suporte em /proc/filesystems
        const wslBinder = await this.execAsync(
          `wsl -d "${distro}" -e sh -c "grep -w binder /proc/filesystems 2>/dev/null || ls -d /dev/binder* /dev/binderfs 2>/dev/null"`,
          25000
        );
        const hasBinder = wslBinder.code === 0 && (wslBinder.stdout.includes('binder') || wslBinder.stdout.includes('binderfs'));
        if (hasBinder) {
          item.status = 'ok';
          item.version = 'WSL2 Binder OK';
          item.actionLabel = undefined;
        } else {
          item.status = 'outdated';
          item.version = 'Requer Kernel Binder';
          item.error = 'WSL2 ativo, mas o kernel padrão não possui o módulo Binder habilitado.';
          item.actionLabel = 'Instalar Kernel Binder';
        }
      } else {
        item.status = 'missing';
        item.error = 'Requer WSL2 instalado no Windows (wsl --install).';
        item.actionLabel = 'Instalar WSL2';
      }
    } else {
      item.status = 'outdated';
      item.version = 'macOS VM Runtime';
      item.error = 'Requer ambiente Linux com binder.';
    }

    return item;
  }

  private static async checkRedroidImage(): Promise<DependencyItem> {
    const item: DependencyItem = {
      id: 'redroid',
      name: 'Imagem Android Stealth Anti-Detect (Galaxy S22 5G)',
      description: 'Imagem nativa blindada anti-detect com hardware Samsung e sensores físicos.',
      status: 'missing',
      required: true,
      actionLabel: 'Baixar Imagem',
    };

    // Executa sem pipes de shell para compatibilidade nativa 100% no cmd/powershell do Windows e Linux
    const inspect = await this.execAsync('docker images --format "{{.Repository}}:{{.Tag}}"');
    if (inspect.code === 0 && inspect.stdout) {
      const tags = inspect.stdout.split('\n').map(t => t.trim()).filter(Boolean);
      const matched = tags.find(tag =>
        tag === ANDROID_STEALTH_CONFIG.REMOTE_IMAGE ||
        tag === ANDROID_STEALTH_CONFIG.REMOTE_IMAGE_LATEST ||
        tag === ANDROID_STEALTH_CONFIG.LOCAL_IMAGE ||
        tag.startsWith('redroid/redroid:')
      );
      if (matched) {
        item.status = 'ok';
        item.version = matched;
        item.actionLabel = undefined;
        return item;
      }
    }

    item.status = 'missing';
    item.error = `Imagem Android Stealth (${ANDROID_STEALTH_CONFIG.REMOTE_IMAGE}) não baixada no Docker local.`;
    item.actionLabel = 'Baixar Imagem';

    return item;
  }

  private static async checkAdb(): Promise<DependencyItem> {
    if (process.platform === 'win32') {
      this.refreshWindowsPath();
    }
    const item: DependencyItem = {
      id: 'adb',
      name: 'Android Debug Bridge (ADB)',
      description: 'Conector de comunicação e controle de comandos com o perfil Android.',
      status: 'missing',
      required: true,
      actionLabel: 'Instalar ADB',
    };

    const check = await this.execAsync('adb version');
    if (check.code === 0 && check.stdout) {
      item.status = 'ok';
      const match = check.stdout.match(/version\s+([0-9\.]+)/i);
      item.version = match ? `v${match[1]}` : 'Instalado';
      item.actionLabel = undefined;
    } else {
      item.status = 'missing';
      item.error = 'Binário do ADB não encontrado no PATH do sistema.';
    }

    return item;
  }

  private static async checkScrcpy(): Promise<DependencyItem> {
    if (process.platform === 'win32') {
      this.refreshWindowsPath();
    }
    const item: DependencyItem = {
      id: 'scrcpy',
      name: 'scrcpy (Display & Controle)',
      description: 'Espelhamento da tela e controle de toque/teclado do celular Android.',
      status: 'missing',
      required: true,
      actionLabel: 'Instalar scrcpy',
    };

    const check = await this.execAsync('scrcpy --version');
    if (check.code === 0 && check.stdout) {
      item.status = 'ok';
      const lines = check.stdout.split('\n');
      item.version = lines[0] || 'Instalado';
      item.actionLabel = undefined;
    } else {
      item.status = 'missing';
      item.error = 'scrcpy não instalado.';
      item.actionLabel = 'Instalar scrcpy';
    }

    return item;
  }

  /**
   * Lê arquivos de configuração no Windows com suporte automático a UTF-16 LE / UTF-8 com ou sem BOM
   */
  private static readConfigFileSafely(filePath: string): string {
    if (!fs.existsSync(filePath)) return '';
    try {
      const buffer = fs.readFileSync(filePath);
      if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
        return buffer.toString('utf16le');
      }
      if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
        return buffer.swap16().toString('utf16le');
      }
      let text = buffer.toString('utf-8');
      if (text.charCodeAt(0) === 0xfeff) {
        text = text.slice(1);
      }
      return text;
    } catch {
      return '';
    }
  }

  /**
   * Faz o download de um arquivo remoto com acompanhamento de progresso em tempo real
   */
  private static async downloadKernelWithProgress(url: string, destPath: string): Promise<void> {
    const res = await fetch(url, {
      redirect: 'follow',
      headers: {
        'User-Agent': 'Geenjutsu-Android-Studio/1.0',
      },
    });

    if (!res.ok || !res.body) {
      throw new Error(`Falha na resposta HTTP (${res.status}): ${res.statusText}`);
    }

    const totalBytes = parseInt(res.headers.get('content-length') || '0', 10);
    let downloadedBytes = 0;
    let lastReport = Date.now();

    const fileStream = fs.createWriteStream(destPath);
    const reader = res.body.getReader();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        fileStream.write(Buffer.from(value));
        downloadedBytes += value.length;

        const now = Date.now();
        if (now - lastReport >= 500) {
          const mb = (downloadedBytes / (1024 * 1024)).toFixed(1);
          const totalMb = totalBytes > 0 ? (totalBytes / (1024 * 1024)).toFixed(1) : '?';
          const percent = totalBytes > 0 ? Math.round((downloadedBytes / totalBytes) * 100) : 0;
          this.emitter.emit('log', `Baixando Kernel WSL2: ${mb} MB / ${totalMb} MB (${percent}%)...`);
          lastReport = now;
        }
      }
    } finally {
      await new Promise((resolve, reject) => {
        fileStream.end((err: any) => (err ? reject(err) : resolve(null)));
      });
    }
  }

  /**
   * Instalação 100% automatizada do Kernel WSL2 com suporte ao módulo Binder no Windows
   */
  private static async installWindowsBinderKernel(): Promise<{ success: boolean; log: string }> {
    const userProfile = process.env.USERPROFILE || process.env.HOME || 'C:\\';
    const kernelDir = path.join(userProfile, '.geenjutsu', 'kernel');
    const kernelFileName = 'wsl2-kernel-redroid-natfix';
    const kernelPath = path.join(kernelDir, kernelFileName);
    const wslConfigPath = path.join(userProfile, '.wslconfig');

    this.emitter.emit('log', '=== Instalação Automatizada do Kernel Binder para WSL2 (Windows) ===');

    // 1. Valida se o WSL2 está instalado e se existe uma distro Linux real (evita cair em docker-desktop)
    const wslCheck = await this.execAsync('wsl --status', 20000);
    if (wslCheck.code !== 0) {
      const msg = 'WSL2 não está instalado ou inicializado. Clique em "Instalar WSL2" primeiro.';
      this.emitter.emit('log', `[ERRO] ${msg}`);
      return { success: false, log: msg };
    }

    const { distro, defaultIsDocker } = await this.getTargetWslDistro();
    if (!distro) {
      const msg =
        'Nenhuma distribuição Linux (ex: Ubuntu) encontrada no WSL2. ' +
        'O Docker Desktop cria apenas distros internas. Instale o Ubuntu pela Microsoft Store ou execute "wsl --install -d Ubuntu" no PowerShell e tente novamente.';
      this.emitter.emit('log', `[ERRO] ${msg}`);
      return { success: false, log: msg };
    }

    if (defaultIsDocker) {
      this.emitter.emit('log', `Distro padrão do WSL2 estava em "docker-desktop". Ajustando padrão para "${distro}"...`);
      const setDefaultRes = await this.execAsync(`wsl --set-default "${distro}"`, 15000);
      if (setDefaultRes.code !== 0 && setDefaultRes.stderr) {
        this.emitter.emit('log', `[AVISO] Não foi possível alterar a distro padrão: ${setDefaultRes.stderr}`);
      }
    }

    // 2. Garante o diretório do kernel
    if (!fs.existsSync(kernelDir)) {
      fs.mkdirSync(kernelDir, { recursive: true });
    }

    // 3. Download do Kernel se não existir ou se for menor que 12MB (arquivo incompleto)
    let needsDownload = true;
    if (fs.existsSync(kernelPath)) {
      try {
        const stat = fs.statSync(kernelPath);
        if (stat.size > 12 * 1024 * 1024) {
          this.emitter.emit('log', `Kernel já encontrado localmente em: ${kernelPath} (${(stat.size / (1024 * 1024)).toFixed(1)} MB)`);
          needsDownload = false;
        } else {
          this.emitter.emit('log', 'Arquivo do kernel local parece incompleto ou corrompido. Baixando versão atualizada...');
        }
      } catch {}
    }

    if (needsDownload) {
      const sources = [
        'https://github.com/akwin1234/damru-wsl2-kernel-redroid-natfix-source/releases/download/v6.6.114.1-damru-redroid-natfix-20260602/wsl2-kernel-redroid-natfix-20260602',
        'https://github.com/mostakimnasim5/WSL2-Linux-Kernel-Rolling/releases/download/latest/bzImage',
      ];

      let downloaded = false;
      const tempPath = `${kernelPath}.tmp`;

      for (const url of sources) {
        this.emitter.emit('log', `Iniciando download do Kernel WSL2 com suporte a Binder e Redroid...`);
        this.emitter.emit('log', `Origem: ${url}`);
        try {
          await this.downloadKernelWithProgress(url, tempPath);
          if (fs.existsSync(tempPath)) {
            const tempStat = fs.statSync(tempPath);
            if (tempStat.size > 12 * 1024 * 1024) {
              if (fs.existsSync(kernelPath)) {
                try { fs.unlinkSync(kernelPath); } catch {}
              }
              fs.renameSync(tempPath, kernelPath);
              downloaded = true;
              this.emitter.emit('log', `Download concluído com sucesso (${(tempStat.size / (1024 * 1024)).toFixed(1)} MB)!`);
              break;
            } else {
              try { fs.unlinkSync(tempPath); } catch {}
              throw new Error(`Arquivo baixado muito pequeno (${tempStat.size} bytes).`);
            }
          }
        } catch (err: any) {
          this.emitter.emit('log', `[AVISO] Falha ao baixar de ${url}: ${err?.message || err}. Tentando mirror...`);
          if (fs.existsSync(tempPath)) {
            try { fs.unlinkSync(tempPath); } catch {}
          }
        }
      }

      if (!downloaded) {
        const errorMsg = 'Falha ao baixar o binário do kernel WSL2 após tentar todas as fontes.';
        this.emitter.emit('log', `[ERRO] ${errorMsg}`);
        return { success: false, log: errorMsg };
      }
    }

    // 4. Configura o .wslconfig
    this.emitter.emit('log', `Configurando arquivo de inicialização do WSL2 (${wslConfigPath})...`);
    try {
      const escapedKernelPath = kernelPath.replace(/\\/g, '\\\\');
      let configContent = this.readConfigFileSafely(wslConfigPath);

      if (/\[wsl2\]/i.test(configContent)) {
        if (/^\s*kernel\s*=/im.test(configContent)) {
          configContent = configContent.replace(/^\s*kernel\s*=.*$/im, `kernel=${escapedKernelPath}`);
        } else {
          configContent = configContent.replace(/\[wsl2\]/i, `[wsl2]\nkernel=${escapedKernelPath}`);
        }
        if (!/nestedVirtualization\s*=/i.test(configContent)) {
          configContent = configContent.replace(/\[wsl2\]/i, `[wsl2]\nnestedVirtualization=true`);
        }
      } else {
        configContent = (configContent ? configContent.trim() + '\n\n' : '') + `[wsl2]\nkernel=${escapedKernelPath}\nnestedVirtualization=true\n`;
      }

      fs.writeFileSync(wslConfigPath, configContent.trim() + '\n', 'utf-8');
      this.emitter.emit('log', `Arquivo .wslconfig atualizado com sucesso (kernel=${escapedKernelPath}).`);
    } catch (err: any) {
      const errorMsg = `Erro ao salvar .wslconfig: ${err?.message || err}`;
      this.emitter.emit('log', `[ERRO] ${errorMsg}`);
      return { success: false, log: errorMsg };
    }

    // 5. Reinicia o WSL2 para recarregar o novo kernel
    this.emitter.emit('log', 'Reiniciando o WSL2 para aplicar o novo kernel customizado...');
    const shutdownRes = await this.execAsync('wsl --shutdown', 30000);
    if (shutdownRes.code !== 0 && shutdownRes.stderr) {
      this.emitter.emit('log', `[AVISO] wsl --shutdown retornou: ${shutdownRes.stderr}`);
    }

    await new Promise((r) => setTimeout(r, 2500));

    // 6. Monta binderfs e configura nós e fstab dentro da distro Linux alvo
    const wslPrefix = `wsl -d "${distro}"`;
    this.emitter.emit('log', `Inicializando WSL2 (${distro}) e configurando nós do Binder IPC...`);
    const setupWslCmd =
      `${wslPrefix} -u root -e sh -c "` +
      'mkdir -p /dev/binderfs && ' +
      '(grep -q \'binder /dev/binderfs\' /etc/fstab 2>/dev/null || echo \'binder /dev/binderfs binder defaults,nofail 0 0\' >> /etc/fstab) && ' +
      'mount -t binder binder /dev/binderfs 2>/dev/null || true; ' +
      'chmod 755 /dev/binderfs 2>/dev/null; ' +
      '([ -e /dev/binderfs/binder ] && ln -sf /dev/binderfs/binder /dev/binder || true); ' +
      '([ -e /dev/binderfs/hwbinder ] && ln -sf /dev/binderfs/hwbinder /dev/hwbinder || true); ' +
      '([ -e /dev/binderfs/vndbinder ] && ln -sf /dev/binderfs/vndbinder /dev/vndbinder || true); ' +
      'chmod 666 /dev/binderfs/binder /dev/binderfs/hwbinder /dev/binderfs/vndbinder /dev/binderfs/binder-control 2>/dev/null || true' +
      '"';

    await this.execAsync(setupWslCmd, 60000);

    // 7. Validação final
    const verifyRes = await this.execAsync(
      `${wslPrefix} -e sh -c "grep -w binder /proc/filesystems 2>/dev/null || ls -d /dev/binder* /dev/binderfs 2>/dev/null"`,
      30000
    );
    const hasBinder = verifyRes.code === 0 && (verifyRes.stdout.includes('binder') || verifyRes.stdout.includes('binderfs'));

    if (hasBinder) {
      const successMsg = 'Kernel customizado WSL2 carregado com sucesso! Módulo Binder ativo e funcional.';
      this.emitter.emit('log', `[SUCESSO] ${successMsg}`);
      return { success: true, log: successMsg };
    } else {
      const kernelVersionCheck = await this.execAsync(`${wslPrefix} -e uname -r`, 15000);
      const isCustomKernel =
        kernelVersionCheck.stdout.toLowerCase().includes('damru') ||
        kernelVersionCheck.stdout.toLowerCase().includes('rolling') ||
        kernelVersionCheck.stdout.includes('6.6');

      if (!isCustomKernel) {
        const errorMsg =
          'O WSL2 reiniciou mas ainda está usando o kernel padrão da Microsoft. ' +
          'Se o seu computador for um PC com virtualização desativada, certifique-se de habilitar a virtualização (Intel VT-x / AMD-V) na BIOS/UEFI ' +
          'e reinicie o computador.';
        this.emitter.emit('log', `[ERRO] ${errorMsg}`);
        return { success: false, log: errorMsg };
      }

      const warnMsg = 'Kernel WSL2 configurado. Se o Binder ainda não aparecer no painel, reinicie o Docker Desktop ou o computador.';
      this.emitter.emit('log', `[AVISO] ${warnMsg}`);
      return { success: true, log: warnMsg };
    }
  }

  static async runAction(id: DependencyId): Promise<{ success: boolean; log: string }> {
    let command = '';
    const os = process.platform;

    this.emitter.emit('log', `Iniciando ação para dependência: ${id}...`);

    if (id === 'redroid') {
      const dockerCheck = await this.execAsync("docker info --format '{{.ServerVersion}}'");
      if (dockerCheck.code !== 0 || !dockerCheck.stdout) {
        const errorMsg = 'O serviço do Docker não está ativo. Por favor, instale ou inicie o Docker antes de baixar a imagem Android.';
        this.emitter.emit('log', `[ERRO] ${errorMsg}`);
        return { success: false, log: errorMsg };
      }

      const targetImage = ANDROID_STEALTH_CONFIG.REMOTE_IMAGE;
      this.emitter.emit('log', `Baixando imagem Android Stealth Oficial: ${targetImage}...`);
      this.emitter.emit('log', `$ docker pull ${targetImage}`);

      return new Promise((resolve) => {
        const child = spawn('docker', ['pull', targetImage], {
          env: {
            ...process.env,
            ...(process.platform === 'linux' ? { DOCKER_CONTEXT: 'default' } : {}),
          },
        });
        let fullLog = '';

        child.stdout?.on('data', (data) => {
          const text = data.toString();
          fullLog += text;
          const lines = text.split('\n').map((l: string) => l.trim()).filter(Boolean);
          for (const line of lines) {
            this.emitter.emit('log', line);
          }
        });

        child.stderr?.on('data', (data) => {
          const text = data.toString();
          fullLog += text;
          const lines = text.split('\n').map((l: string) => l.trim()).filter(Boolean);
          for (const line of lines) {
            this.emitter.emit('log', line);
          }
        });

        child.on('close', async (code) => {
          const success = code === 0;
          this.emitter.emit('log', success ? 'Download e verificação da imagem concluídos com sucesso!' : `Processo finalizou com código ${code}.`);
          resolve({
            success,
            log: fullLog,
          });
        });

        child.on('error', (err) => {
          const errMsg = `Erro ao executar docker: ${err.message}`;
          this.emitter.emit('log', errMsg);
          resolve({
            success: false,
            log: errMsg,
          });
        });
      });
    }

    if (id === 'wsl') {
      if (os === 'win32') {
        command = 'powershell -Command "Start-Process wsl -ArgumentList \'--install --no-launch\' -Verb RunAs -Wait"';
      }
    } else if (id === 'binder') {
      if (os === 'linux') {
        // - fstab usa "defaults" (o typo "default" faz o mount falhar no boot e o Binder "some" a cada reinício)
        // - chmod apenas nos nós; nunca no diretório /dev/binderfs (666 remove o bit de execução e bloqueia o acesso)
        // - Garante módulos netfilter/iptables e veth para o Docker funcionar perfeitamente
        command = 'pkexec bash -c "mkdir -p /dev/binderfs && (sed -i \'s#^binder /dev/binderfs binder default,nofail#binder /dev/binderfs binder defaults,nofail#\' /etc/fstab || true) && (grep -q \'binder /dev/binderfs\' /etc/fstab || echo \'binder /dev/binderfs binder defaults,nofail 0 0\' >> /etc/fstab) && (mountpoint -q /dev/binderfs || mount /dev/binderfs 2>/dev/null || mount -t binder binder /dev/binderfs 2>/dev/null || true) && (modprobe binder_linux devices=binder,hwbinder,vndbinder 2>/dev/null || true) && (modprobe veth xt_tcpudp iptable_nat xt_nat nf_nat br_netfilter 2>/dev/null || true) && chmod 755 /dev/binderfs 2>/dev/null; ([ -e /dev/binderfs/binder ] && ln -sf /dev/binderfs/binder /dev/binder || true) && ([ -e /dev/binderfs/hwbinder ] && ln -sf /dev/binderfs/hwbinder /dev/hwbinder || true) && ([ -e /dev/binderfs/vndbinder ] && ln -sf /dev/binderfs/vndbinder /dev/vndbinder || true) && chmod 666 /dev/binderfs/binder /dev/binderfs/hwbinder /dev/binderfs/vndbinder /dev/binderfs/binder-control 2>/dev/null || true; mkdir -p /etc/modules-load.d && printf \'veth\\nxt_tcpudp\\niptable_nat\\nxt_nat\\nnf_nat\\nbr_netfilter\\nbinder_linux\\n\' > /etc/modules-load.d/docker-netfilter.conf"';
      } else if (os === 'win32') {
        return await this.installWindowsBinderKernel();
      }
    } else if (id === 'scrcpy') {
      if (os === 'linux') {
        command = 'pkexec bash -c "apt-get update && apt-get install -y scrcpy"';
      } else if (os === 'win32') {
        command = 'winget install Genymobile.scrcpy --accept-source-agreements --accept-package-agreements --disable-interactivity || choco install scrcpy -y';
      }
    } else if (id === 'adb') {
      if (os === 'linux') {
        command = 'pkexec bash -c "apt-get update && apt-get install -y adb"';
      } else if (os === 'win32') {
        command = 'winget install Google.PlatformTools --accept-source-agreements --accept-package-agreements --disable-interactivity || choco install adb -y';
      }
    } else if (id === 'docker') {
      if (os === 'linux') {
        command = 'pkexec bash -c "modprobe veth xt_tcpudp iptable_nat xt_nat nf_nat br_netfilter 2>/dev/null || true; mkdir -p /etc/modules-load.d && printf \'veth\\nxt_tcpudp\\niptable_nat\\nxt_nat\\nnf_nat\\nbr_netfilter\\n\' > /etc/modules-load.d/docker-netfilter.conf; (which docker >/dev/null || (apt-get update && apt-get install -y docker.io)) && systemctl enable --now docker && (getent group docker || groupadd docker) && usermod -aG docker $USER && chmod 666 /var/run/docker.sock 2>/dev/null || true"';
      } else if (os === 'win32') {
        command = 'powershell -Command "if (Test-Path \'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe\') { Start-Process \'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe\' } else { winget install Docker.DockerDesktop --accept-source-agreements --accept-package-agreements --disable-interactivity }"';
      }
    }

    if (!command) {
      const msg = `Nenhum script automatizado para ${id} na plataforma ${os}.`;
      this.emitter.emit('log', msg);
      return { success: false, log: msg };
    }

    this.emitter.emit('log', `$ ${command}`);
    const result = await this.execAsync(command);
    if (os === 'win32') {
      this.refreshWindowsPath();
    }
    const combinedLog = result.stdout + (result.stderr ? '\n' + result.stderr : '');
    this.emitter.emit('log', combinedLog || (result.code === 0 ? 'Concluído com sucesso.' : 'Falha na execução.'));

    return {
      success: result.code === 0,
      log: combinedLog,
    };
  }
}
