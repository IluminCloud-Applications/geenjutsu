import React, { useState, useEffect } from 'react';
import { clsx } from 'clsx';
import { useProfiles } from '../../context/ProfileContext';
import { useI18n } from '../../context/I18nContext';
import { Button } from '../ui/Button';
import { Dropdown, DropdownItem } from '../ui/Dropdown';
import { ContextMenu } from '../ui/ContextMenu';
import { Badge } from '../ui/Badge';
import { ConfirmModal } from '../ui/ConfirmModal';
import { getCountryFlag } from '../../utils/proxyParser';
import { ProfileTagCell } from './ProfileTagCell';
import { ExportProfileModal } from './ExportProfileModal';
import { ImportCookiesModal } from './ImportCookiesModal';
import { WarmupModal } from './WarmupModal';
import { InstallApkModal } from './InstallApkModal';
import { formatCreatedDate, formatLastOpenedDate } from '../../utils/dateFormatter';

interface ProfileRowProps {
  profile: any;
  showNotes?: boolean;
  showProxy?: boolean;
  showTags?: boolean;
  isCompact?: boolean;
}

export const ProfileRow: React.FC<ProfileRowProps> = ({
  profile,
  showNotes = true,
  showProxy = true,
  showTags = true,
  isCompact = false,
}) => {
  const {
    toggleLaunchProfile,
    isProfileEconomy,
    setEditingProfile,
    updateProfile,
    moveToTrash,
    restoreFromTrash,
    permanentDelete,
    togglePinProfile,
    privacyConfig,
    sessionExemptProfileIds,
    proxies,
    profiles,
    isProfileWarming,
    setTestingProxyTarget,
  } = useProfiles();
  const { t } = useI18n();
  const [isEditingNotes, setIsEditingNotes] = useState(false);
  const [noteValue, setNoteValue] = useState(profile.notes || '');
  const isCancellingNotesRef = React.useRef(false);

  useEffect(() => {
    if (!isEditingNotes) {
      setNoteValue(profile.notes || '');
    }
  }, [profile.notes, isEditingNotes]);

  const isExempt = sessionExemptProfileIds.includes(profile.id);
  const shouldBlurName = privacyConfig.blurName && !isExempt;
  const shouldBlurProxy = privacyConfig.blurProxy && !isExempt;
  const shouldBlurNotes = privacyConfig.blurNotes && !isExempt;

  const [confirmTrash, setConfirmTrash] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [isExportModalOpen, setIsExportModalOpen] = useState(false);
  const [isImportCookiesModalOpen, setIsImportCookiesModalOpen] = useState(false);
  const [isWarmupModalOpen, setIsWarmupModalOpen] = useState(false);
  const [isInstallApkModalOpen, setIsInstallApkModalOpen] = useState(false);
  
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);

  const isRunning = profile.status === 'running';
  const isLaunching = profile.status === 'launching';
  const isWarming = isProfileWarming(profile.id);
  const isEconomy = isProfileEconomy ? isProfileEconomy(profile.id) : Boolean(profile.isEconomyMode);

  // Periodic ticker to update relative time (e.g. Há 5 min)
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick(t => t + 1), 30000);
    return () => clearInterval(timer);
  }, []);

  const handleSaveNotes = () => {
    if (isCancellingNotesRef.current) {
      isCancellingNotesRef.current = false;
      return;
    }
    setIsEditingNotes(false);
    const trimmed = noteValue.trim();
    if (trimmed !== (profile.notes || '')) {
      updateProfile({
        id: profile.id,
        notes: trimmed,
      });
    }
  };

  const getPlatformIcon = () => {
    const platformMap: Record<string, string> = {
      facebook: 'ri-facebook-circle-fill',
      chrome:   'ri-google-fill',
      tiktok:   'ri-tiktok-fill',
      google:   'ri-google-fill',
      amazon:   'ri-amazon-fill',
      general:  'ri-global-line',
    };
    return platformMap[profile.platform] ?? 'ri-global-line';
  };

  const renderOsBadges = () => {
    if (profile.runtime === 'android' || profile.os === 'android') {
      return (
        <div className="flex items-center gap-1 text-emerald-500">
          <i className="ri-android-fill text-[12px]" title="Android" />
        </div>
      );
    }
    const isApple   = profile.os === 'mac';
    const isWindows = profile.os === 'windows' || profile.browser.includes('Windows');
    const isLinux   = profile.os === 'linux';
    return (
      <div className="flex items-center gap-1 text-[var(--muted)]">
        {isApple   && <i className="ri-apple-fill text-[11px]" title="macOS" />}
        {isWindows && <i className="ri-windows-fill text-[11px]" title="Windows" />}
        {isLinux   && <i className="ri-ubuntu-fill text-[11px]" title="Linux" />}
      </div>
    );
  };

  const matchedProxy = React.useMemo(() => {
    if (!profile.proxy || profile.proxy.type === 'direct') return null;

    // 1. Match estrito por ID quando o perfil estiver vinculado a um proxy salvo
    if (profile.proxy.proxyId) {
      const byId = proxies.find(p => p.id === profile.proxy?.proxyId);
      if (byId) return byId;
    }

    // 2. Se não houver proxyId, match estrito por host + porta + usuário (nunca apenas por host)
    const host = profile.proxy.host || (profile.proxy.ipDisplay ? profile.proxy.ipDisplay.split(':')[0] : '');
    const port = profile.proxy.port || (profile.proxy.ipDisplay ? profile.proxy.ipDisplay.split(':')[1] : '');
    const user = profile.proxy.username;

    if (host && port) {
      return (
        proxies.find(
          p =>
            p.host === host &&
            String(p.port) === String(port) &&
            (!user || p.username === user)
        ) || null
      );
    }

    return null;
  }, [profile.proxy, proxies]);

  const proxyDisplayName = profile.proxy?.name || matchedProxy?.name;
  const proxyHostDisplay =
    profile.proxy?.ipDisplay ||
    (profile.proxy?.host ? `${profile.proxy.host}:${profile.proxy.port || ''}` : matchedProxy ? `${matchedProxy.host}:${matchedProxy.port}` : '');
  const proxyCountryCode = profile.proxy?.countryCode || matchedProxy?.countryCode;
  const proxyProtocol = profile.proxy?.type
    ? profile.proxy.type === 'http' ? 'HTTPS' : profile.proxy.type.toUpperCase()
    : matchedProxy?.type
    ? matchedProxy.type === 'http' ? 'HTTPS' : matchedProxy.type.toUpperCase()
    : null;

  const hasProxy = !!(
    profile.proxy &&
    profile.proxy.type !== 'direct' &&
    (profile.proxy.host || matchedProxy?.host || profile.proxy.ipDisplay)
  );

  const handleTestProxy = () => {
    // Busca estritamente o proxy salvo selecionado pelo ID, ou o matchedProxy exato
    const savedProxy = (profile.proxy?.proxyId ? proxies.find(p => p.id === profile.proxy?.proxyId) : null) || matchedProxy;

    // Prioriza sempre as configurações reais do perfil
    const host = profile.proxy?.host || savedProxy?.host || (profile.proxy?.ipDisplay ? profile.proxy.ipDisplay.split(':')[0] : '') || '';
    const port = profile.proxy?.port || savedProxy?.port || (profile.proxy?.ipDisplay ? profile.proxy.ipDisplay.split(':')[1] : '') || '';
    const username = profile.proxy?.username ?? savedProxy?.username;
    const password = profile.proxy?.password ?? savedProxy?.password;
    const type = profile.proxy?.type || savedProxy?.type || (host ? 'socks5' : 'direct');
    const name = profile.proxy?.name || savedProxy?.name || (host ? `${host}:${port}` : t.proxyTestModal.directConnection);

    setTestingProxyTarget({
      profileId: profile.id,
      type: type === 'direct' ? 'direct' : type,
      host: host || undefined,
      port: port || undefined,
      username: username || undefined,
      password: password || undefined,
      name,
      profileName: profile.name,
    });
  };

  const isAndroid = profile.runtime === 'android';

  const menuItems: DropdownItem[] = profile.isTrash
    ? [
        { label: t.actions.restore, icon: 'ri-restart-line', onClick: () => restoreFromTrash(profile.id) },
        { label: t.actions.permanentDelete, icon: 'ri-delete-bin-7-line', onClick: () => setConfirmDelete(true), danger: true, divider: true },
      ]
    : isAndroid
    ? [
        {
          label: profile.isPinned ? t.actions.unpin : t.actions.pin,
          icon: profile.isPinned ? 'ri-unpin-line' : 'ri-pushpin-line',
          onClick: () => togglePinProfile(profile.id),
        },
        { label: t.actions.edit, icon: 'ri-edit-line', onClick: () => setEditingProfile(profile) },
        ...((isRunning || isLaunching)
          ? [
              {
                label: 'Forçar Parada',
                icon: 'ri-stop-circle-line text-red-500',
                onClick: () => toggleLaunchProfile(profile.id),
              },
            ]
          : []),
        ...(isRunning && isAndroid
          ? [
              {
                label: 'Abrir Tela (scrcpy)',
                icon: 'ri-mac-line text-emerald-500',
                onClick: () => window.geenjutsuApi?.openAndroidScreen?.(profile.id),
              },
              {
                label: 'Instalar Aplicativos (APK)',
                icon: 'ri-download-cloud-2-line text-blue-500',
                onClick: () => setIsInstallApkModalOpen(true),
              },
            ]
          : isRunning
          ? [
              {
                label: 'Abrir Tela (scrcpy)',
                icon: 'ri-mac-line text-emerald-500',
                onClick: () => window.geenjutsuApi?.openAndroidScreen?.(profile.id),
              },
            ]
          : []),
        {
          label: t.actions.testProxy,
          icon: 'ri-radar-line',
          onClick: handleTestProxy,
        },
        { label: t.actions.export, icon: 'ri-download-2-line', onClick: () => setIsExportModalOpen(true) },
        { label: t.actions.trash, icon: 'ri-delete-bin-line', onClick: () => setConfirmTrash(true), danger: true, divider: true },
      ]
    : [
        {
          label: profile.isPinned ? t.actions.unpin : t.actions.pin,
          icon: profile.isPinned ? 'ri-unpin-line' : 'ri-pushpin-line',
          onClick: () => togglePinProfile(profile.id),
        },
        ...(!isRunning && !isLaunching && !isWarming
          ? [
              {
                label: t.actions.launchEconomy || 'Abrir em Modo Economia',
                icon: 'ri-leaf-line text-emerald-500',
                onClick: () => toggleLaunchProfile(profile.id, { economyMode: true }),
              },
            ]
          : []),
        { label: t.actions.edit, icon: 'ri-edit-line', onClick: () => setEditingProfile(profile) },
        ...((isRunning || isLaunching)
          ? [
              {
                label: 'Forçar Parada',
                icon: 'ri-stop-circle-line text-red-500',
                onClick: () => toggleLaunchProfile(profile.id),
              },
            ]
          : []),
        {
          label: isWarming ? (t.actions.warming || 'Aquecendo...') : (t.actions.warmup || 'Aquecer'),
          icon: isWarming ? 'ri-fire-fill text-amber-500' : 'ri-fire-line',
          onClick: () => setIsWarmupModalOpen(true),
        },
        {
          label: t.actions.testProxy,
          icon: 'ri-radar-line',
          onClick: handleTestProxy,
        },
        { label: t.actions.importCookies || 'Importar', icon: 'ri-upload-2-line', onClick: () => setIsImportCookiesModalOpen(true) },
        { label: t.actions.export, icon: 'ri-download-2-line', onClick: () => setIsExportModalOpen(true) },
        { label: t.actions.trash, icon: 'ri-delete-bin-line', onClick: () => setConfirmTrash(true), danger: true, divider: true },
      ];

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    window.dispatchEvent(new CustomEvent('geenjutsu:close-context-menu'));
    setContextMenu({ x: e.clientX, y: e.clientY });
  };

  const allAppTags = React.useMemo(() => {
    const set = new Set<string>();
    profiles.forEach(p => p.tags?.forEach(t => t && set.add(t.trim())));
    proxies.forEach(pr => pr.tags?.forEach(t => t && set.add(t.trim())));
    return Array.from(set).sort();
  }, [profiles, proxies]);

  return (
    <>
      <tr
        onContextMenu={handleContextMenu}
        className={clsx(
          'group border-b border-[var(--table-border)] transition-colors duration-100',
          'hover:bg-[var(--table-row-hover)] cursor-default',
          isRunning && 'bg-emerald-500/[0.025]',
          profile.isPinned && !isRunning && 'bg-amber-500/[0.015]',
          contextMenu && 'bg-[var(--table-row-hover)]'
        )}
      >
        <td
          className={clsx(
            'py-3 min-w-0 transition-colors',
            isCompact ? 'px-2.5 sm:px-3' : 'px-3 sm:px-5'
          )}
        >
          <div className="flex flex-col gap-0.5 min-w-0">
            <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap min-w-0">
              <i className={clsx(getPlatformIcon(), 'text-[var(--muted)] text-[14px] flex-shrink-0')} />
              <span
                className={clsx(
                  'text-[12.5px] font-semibold text-[var(--foreground)] tracking-tight truncate transition-all duration-200',
                  shouldBlurName && 'filter blur-[5px] select-none',
                  isCompact ? 'max-w-[160px]' : 'max-w-[300px]'
                )}
                title={profile.name}
              >
                {profile.name}
              </span>
              {isRunning && isEconomy && (
                <span
                  title={t.actions.economyTooltip || 'Navegador aberto em Modo Economia (vídeos e imagens bloqueados para poupar tráfego do proxy)'}
                  className="inline-flex items-center gap-1 text-[9.5px] font-medium text-emerald-400 bg-emerald-500/10 border border-emerald-500/25 px-1.5 py-0.2 rounded flex-shrink-0"
                >
                  <i className="ri-leaf-line text-[10px]" />
                  <span className="hidden sm:inline">{t.actions.economyBadge || 'Economia'}</span>
                </span>
              )}
              {profile.isPinned && (
                <span
                  title={t.actions.pinnedToTop}
                  onClick={e => {
                    e.stopPropagation();
                    togglePinProfile(profile.id);
                  }}
                  className="inline-flex items-center justify-center text-amber-500 flex-shrink-0 cursor-pointer hover:text-amber-600 transition-colors"
                >
                  <i className="ri-pushpin-fill text-[11.5px] -rotate-45" />
                </span>
              )}
              {isWarming ? (
                <span
                  title={t.actions.warmingTooltip || 'Aquecendo'}
                  onClick={e => {
                    e.stopPropagation();
                    setIsWarmupModalOpen(true);
                  }}
                  className="inline-flex items-center justify-center text-amber-500 flex-shrink-0 cursor-pointer animate-pulse"
                >
                  <i className="ri-fire-fill text-[12px]" />
                </span>
              ) : profile.warmupConfig?.enabled ? (
                <span
                  title={t.actions.warmup || 'Aquecer'}
                  onClick={e => {
                    e.stopPropagation();
                    setIsWarmupModalOpen(true);
                  }}
                  className="inline-flex items-center justify-center text-red-500 hover:text-red-400 flex-shrink-0 cursor-pointer transition-colors"
                >
                  <i className="ri-fire-fill text-[12px]" />
                </span>
              ) : null}
              {renderOsBadges()}
            </div>

            <div
              className={clsx(
                'flex items-center text-[10px] text-[var(--muted)] opacity-75 mt-0.5 flex-wrap',
                isCompact ? 'gap-1.5 ml-5' : 'gap-2 ml-6'
              )}
            >
              {!isCompact && <span>{t.table.created}: {formatCreatedDate(profile.createdAt)}</span>}
              {!isCompact && <span className="w-0.5 h-0.5 rounded-full bg-[var(--muted)]" />}
              <span>{t.table.lastOpened}: {formatLastOpenedDate(profile.lastLaunchedAt, isRunning)}</span>

              {/* Compact Proxy badge when Proxy column is hidden (!showProxy) */}
              {!showProxy && (proxyHostDisplay || proxyDisplayName) && (
                <span
                  className="inline-flex items-center gap-1 text-[9.5px] font-medium text-[var(--muted-fg)] bg-[var(--muted-bg)] px-1.5 py-0.5 rounded border border-[var(--border)]/70 flex-shrink-0"
                  title={proxyHostDisplay}
                >
                  {proxyCountryCode ? getCountryFlag(proxyCountryCode) : <i className="ri-shield-keyhole-line text-[10px]" />}
                  <span className={clsx('truncate max-w-[120px]', shouldBlurProxy && 'filter blur-[4px] select-none')}>
                    {proxyDisplayName || proxyHostDisplay}
                  </span>
                </span>
              )}

              {/* Compact Tags pills when Tags column is hidden (!showTags) */}
              {!showTags && profile.tags && profile.tags.length > 0 && (
                <div className="inline-flex items-center gap-1 flex-wrap">
                  {profile.tags.slice(0, isCompact ? 1 : 2).map((tag: string, idx: number) => (
                    <span
                      key={idx}
                      className="text-[9.5px] font-medium text-[var(--muted-fg)] bg-[var(--muted-bg)]/80 px-1.5 py-0.5 rounded border border-[var(--border)]/60 truncate max-w-[80px]"
                    >
                      #{tag}
                    </span>
                  ))}
                  {profile.tags.length > (isCompact ? 1 : 2) && (
                    <span
                      className="text-[9px] font-mono text-[var(--muted)]"
                      title={profile.tags.slice(isCompact ? 1 : 2).join(', ')}
                    >
                      +{profile.tags.length - (isCompact ? 1 : 2)}
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>
        </td>

        {showNotes && (
          <td className="py-3 px-4 text-[12px] text-[var(--muted)] max-w-[200px]">
            {isEditingNotes ? (
              <input
                autoFocus
                type="text"
                value={noteValue}
                onChange={e => setNoteValue(e.target.value)}
                onBlur={handleSaveNotes}
                onClick={e => e.stopPropagation()}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.currentTarget.blur();
                  } else if (e.key === 'Escape') {
                    isCancellingNotesRef.current = true;
                    setNoteValue(profile.notes || '');
                    setIsEditingNotes(false);
                  }
                }}
                className="w-full bg-[var(--muted-bg)] border border-[var(--border)] rounded-md px-2 py-1 text-[12px] text-[var(--foreground)] focus:outline-none focus:border-red-500/60 focus:ring-1 focus:ring-red-500/10"
              />
            ) : (
              <span
                onClick={e => {
                  e.stopPropagation();
                  if (!shouldBlurNotes) {
                    setNoteValue(profile.notes || '');
                    setIsEditingNotes(true);
                  }
                }}
                className={clsx(
                  'cursor-text hover:text-[var(--foreground)] transition-colors inline-block w-full truncate',
                  shouldBlurNotes && 'filter blur-[5px] select-none pointer-events-none'
                )}
                title={shouldBlurNotes ? undefined : (profile.notes || t.table.clickToEdit)}
              >
                {profile.notes || <span className="opacity-25">—</span>}
              </span>
            )}
          </td>
        )}

        {showProxy && (
          <td className="py-3 px-4 whitespace-nowrap">
            {proxyHostDisplay || proxyDisplayName ? (
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-7 h-7 rounded-lg bg-[var(--muted-bg)] border border-[var(--border)] flex items-center justify-center flex-shrink-0 text-sm shadow-2xs">
                  {proxyCountryCode ? (
                    getCountryFlag(proxyCountryCode)
                  ) : (
                    <i className="ri-shield-keyhole-line text-xs text-[var(--muted)]" />
                  )}
                </div>

                <div className="flex flex-col gap-0.5 min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={clsx(
                        'text-[12px] font-semibold text-[var(--foreground)] tracking-tight truncate max-w-[150px] transition-all duration-200',
                        shouldBlurProxy && 'filter blur-[5px] select-none'
                      )}
                    >
                      {proxyDisplayName || proxyHostDisplay}
                    </span>
                    {proxyProtocol && (
                      <span className="text-[9px] font-mono px-1 py-0.2 rounded bg-[var(--muted-bg)] text-[var(--muted-fg)] border border-[var(--border)] uppercase leading-tight flex-shrink-0">
                        {proxyProtocol}
                      </span>
                    )}
                  </div>

                  {proxyDisplayName && proxyHostDisplay && (
                    <span
                      className={clsx(
                        'text-[10.5px] font-mono text-[var(--muted)] truncate max-w-[150px] transition-all duration-200',
                        shouldBlurProxy && 'filter blur-[5px] select-none'
                      )}
                    >
                      {proxyHostDisplay}
                    </span>
                  )}
                </div>
              </div>
            ) : (
              <span className="text-[12px] text-[var(--muted)] opacity-25">—</span>
            )}
          </td>
        )}

        {showTags && (
          <td className="py-3 px-4">
            <ProfileTagCell
              profileId={profile.id}
              tags={profile.tags || []}
              onUpdateTags={newTags => updateProfile({ id: profile.id, tags: newTags })}
              allAppTags={allAppTags}
            />
          </td>
        )}

        <td
          className={clsx(
            'sticky right-0 z-10 bg-[var(--card)] group-hover:bg-[var(--table-row-hover)] py-3 text-right whitespace-nowrap transition-colors flex-shrink-0 shadow-[-8px_0_12px_-6px_rgba(0,0,0,0.06)]',
            isCompact ? 'px-2 sm:px-3 w-[100px]' : 'px-3 sm:px-4 w-36 min-w-[124px]'
          )}
        >
          <div className="inline-flex items-center justify-end gap-1.5 w-full">
            {profile.isTrash ? (
              <Button variant="secondary" size="sm" onClick={() => restoreFromTrash(profile.id)}>
                {t.actions.restore}
              </Button>
            ) : isWarming ? (
              <Button
                variant="secondary"
                size="sm"
                icon="ri-fire-fill text-amber-500 animate-pulse"
                onClick={() => setIsWarmupModalOpen(true)}
                title={t.actions.warmingTooltip || 'Perfil em processo de aquecimento. Clique para ver ou interromper.'}
                className={clsx(
                  'border-amber-500/35 bg-amber-500/10 text-amber-500 hover:bg-amber-500/20 hover:border-amber-500/50 font-semibold cursor-pointer text-xs',
                  isCompact ? 'min-w-[80px] px-2' : 'min-w-[96px]'
                )}
              >
                {t.actions.warming || 'Aquecendo'}
              </Button>
            ) : isLaunching ? (
              <Button
                variant="launch"
                size="sm"
                icon="ri-loader-4-line animate-spin"
                disabled
                className={clsx(
                  'opacity-90 text-xs',
                  isCompact ? 'min-w-[70px] px-2' : 'min-w-[84px]'
                )}
              >
                {t.actions.launching || 'Abrindo...'}
              </Button>
            ) : (
              <>
                {isRunning && isAndroid && (
                  <>
                    {!isCompact ? (
                      <>
                        <Button
                          variant="secondary"
                          size="sm"
                          icon="ri-download-cloud-2-line text-blue-500"
                          onClick={() => setIsInstallApkModalOpen(true)}
                          title="Instalar Aplicativos (APK / XAPK)"
                          className="px-2 font-medium text-[11px]"
                        >
                          APK
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          icon="ri-mac-line text-emerald-500"
                          onClick={() => window.geenjutsuApi?.openAndroidScreen?.(profile.id)}
                          title="Abrir Tela (scrcpy)"
                          className="px-2.5 font-medium text-[11px]"
                        >
                          Tela
                        </Button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => window.geenjutsuApi?.openAndroidScreen?.(profile.id)}
                        title="Abrir Tela (scrcpy)"
                        className="w-7 h-7 flex items-center justify-center rounded-md border border-[var(--border)] bg-[var(--muted-bg)] text-emerald-500 hover:bg-emerald-500/10 hover:border-emerald-500/30 transition-colors cursor-pointer flex-shrink-0"
                      >
                        <i className="ri-mac-line text-xs" />
                      </button>
                    )}
                  </>
                )}
                <Button
                  variant={isRunning ? 'stop' : 'launch'}
                  size="sm"
                  icon={isRunning ? 'ri-stop-fill' : 'ri-play-fill'}
                  onClick={() => toggleLaunchProfile(profile.id)}
                  className={clsx(isCompact ? 'min-w-[68px] px-2 text-xs' : 'min-w-[76px]')}
                >
                  {isRunning ? t.actions.stop : t.actions.start}
                </Button>
              </>
            )}

            <Dropdown
              trigger={
                <button
                  type="button"
                  className="w-7 h-7 flex items-center justify-center text-[var(--muted)] hover:text-[var(--foreground)] rounded-md hover:bg-[var(--muted-bg)] transition-colors cursor-pointer flex-shrink-0"
                >
                  <i className="ri-more-2-fill text-sm leading-none" />
                </button>
              }
              items={menuItems}
              align="right"
            />
          </div>
        </td>
      </tr>

      {contextMenu && (
        <ContextMenu x={contextMenu.x} y={contextMenu.y} items={menuItems} onClose={() => setContextMenu(null)} />
      )}

      {confirmTrash && (
        <ConfirmModal
          isOpen={confirmTrash}
          onClose={() => setConfirmTrash(false)}
          onConfirm={() => moveToTrash(profile.id)}
          title={t.profileModals.trashTitle}
          description={t.profileModals.trashDescription(profile.name)}
          confirmLabel={t.profileModals.trashConfirm}
          danger={false}
        />
      )}

      {confirmDelete && (
        <ConfirmModal
          isOpen={confirmDelete}
          onClose={() => setConfirmDelete(false)}
          onConfirm={() => permanentDelete(profile.id)}
          title={t.profileModals.deleteTitle}
          description={t.profileModals.deleteDescription(profile.name)}
          confirmLabel={t.profileModals.deleteConfirm}
          danger={true}
        />
      )}

      {isExportModalOpen && (
        <ExportProfileModal
          isOpen={isExportModalOpen}
          onClose={() => setIsExportModalOpen(false)}
          profile={profile}
        />
      )}

      {isImportCookiesModalOpen && (
        <ImportCookiesModal
          isOpen={isImportCookiesModalOpen}
          onClose={() => setIsImportCookiesModalOpen(false)}
          profile={profile}
        />
      )}

      {isWarmupModalOpen && (
        <WarmupModal
          isOpen={isWarmupModalOpen}
          onClose={() => setIsWarmupModalOpen(false)}
          profile={profile}
        />
      )}

      {isInstallApkModalOpen && (
        <InstallApkModal
          isOpen={isInstallApkModalOpen}
          onClose={() => setIsInstallApkModalOpen(false)}
          profile={profile}
        />
      )}
    </>
  );
};
