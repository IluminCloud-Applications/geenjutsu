import React, { useState } from 'react';
import { clsx } from 'clsx';
import { useProfiles } from '../../context/ProfileContext';
import { useI18n } from '../../context/I18nContext';
import { ProfileRow } from './ProfileRow';
import { Button } from '../ui/Button';
import { ConfirmModal } from '../ui/ConfirmModal';
import { useContainerWidth } from '../../hooks/useContainerWidth';

export const ProfileTable: React.FC = () => {
  const { filteredProfiles, selectedFolderId, setIsCreateModalOpen, emptyTrash } = useProfiles();
  const { t } = useI18n();
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false);
  const [containerRef, containerWidth] = useContainerWidth<HTMLDivElement>();

  const isTrashView = selectedFolderId === 'trash';

  // Breakpoints de visibilidade de colunas baseados na largura REAL disponível no container da tabela:
  // 1. Notas: primeira a ser ocultada ao diminuir o width
  const showNotes = containerWidth >= 1060;

  // 2. Proxy: segunda a ser ocultada (vira badge compacto na sublinha do perfil)
  const showProxy = containerWidth >= 860;

  // 3. Tags: terceira a ser ocultada (ex: quando o usuário divide a tela com 2 janelas lado a lado)
  const showTags = containerWidth >= 680;

  // Modo ultra-compacto (< 500px) para telas/janelas muito estreitas
  const isCompact = containerWidth < 500;

  // Quantidade real de colunas visíveis para colSpan perfeito
  const visibleColumnCount = 2 + (showNotes ? 1 : 0) + (showProxy ? 1 : 0) + (showTags ? 1 : 0);

  return (
    <div
      ref={containerRef}
      className="flex-1 w-full overflow-x-auto overflow-y-auto bg-[var(--card)] select-none pb-12"
    >
      {isTrashView && filteredProfiles.length > 0 && (
        <div className="flex items-center justify-between px-4 py-2 bg-amber-500/5 border-b border-amber-500/20 text-xs text-[var(--muted)]">
          <div className="flex items-center gap-2">
            <i className="ri-information-line text-amber-500 text-sm flex-shrink-0" />
            <span className="text-[12px] text-[var(--foreground)]">
              Perfis na lixeira mantêm seus dados e containers preservados. Eles só serão apagados caso você confirme a exclusão definitiva.
            </span>
          </div>
          <Button
            variant="danger"
            size="sm"
            icon="ri-delete-bin-7-line"
            onClick={() => setConfirmEmptyTrash(true)}
            className="text-xs font-medium ml-3 flex-shrink-0"
          >
            {t.actions.emptyTrash || 'Esvaziar Lixeira'}
          </Button>
        </div>
      )}

      <table className="w-full text-left border-collapse min-w-full table-auto">
        <thead className="sticky top-0 z-20 bg-[var(--table-header)] border-b border-[var(--table-border)]">
          <tr>
            <th
              className={clsx(
                'py-2.5 text-[10.5px] font-semibold text-[var(--muted)] tracking-wider uppercase min-w-[130px]',
                isCompact ? 'px-2.5 sm:px-3' : 'px-3 sm:px-5'
              )}
            >
              {t.table.profileName}
            </th>
            {showNotes && (
              <th className="py-2.5 px-4 text-[10.5px] font-semibold text-[var(--muted)] tracking-wider uppercase w-[22%] max-w-[220px]">
                {t.table.notes}
              </th>
            )}
            {showProxy && (
              <th className="py-2.5 px-4 text-[10.5px] font-semibold text-[var(--muted)] tracking-wider uppercase w-[18%] min-w-[130px]">
                {t.table.proxy}
              </th>
            )}
            {showTags && (
              <th className="py-2.5 px-4 text-[10.5px] font-semibold text-[var(--muted)] tracking-wider uppercase w-[15%] min-w-[110px]">
                {t.table.tags}
              </th>
            )}
            <th
              className={clsx(
                'sticky right-0 z-20 bg-[var(--table-header)] py-2.5 text-right text-[10.5px] font-semibold text-[var(--muted)] tracking-wider uppercase shadow-[-8px_0_12px_-6px_rgba(0,0,0,0.06)] whitespace-nowrap',
                isCompact ? 'px-2.5 sm:px-3 w-[100px]' : 'px-3 sm:px-4 w-36 min-w-[124px]'
              )}
            >
              {t.table.actions || 'Actions'}
            </th>
          </tr>
        </thead>
        <tbody>
          {filteredProfiles.length > 0 ? (
            filteredProfiles.map(profile => (
              <ProfileRow
                key={profile.id}
                profile={profile}
                showNotes={showNotes}
                showProxy={showProxy}
                showTags={showTags}
                isCompact={isCompact}
              />
            ))
          ) : (
            <tr>
              <td colSpan={visibleColumnCount} className="py-20 text-center">
                <div className="flex flex-col items-center justify-center gap-3">
                  <div className="w-11 h-11 rounded-2xl bg-[var(--muted-bg)] flex items-center justify-center">
                    <i className={isTrashView ? 'ri-delete-bin-line text-xl text-[var(--muted)]' : 'ri-folder-open-line text-xl text-[var(--muted)]'} />
                  </div>
                  <span className="text-[12.5px] text-[var(--muted)] font-medium">
                    {isTrashView ? ((t.table as any).emptyTrashFolder || 'Lixeira vazia') : t.table.emptyProfiles}
                  </span>
                  {!isTrashView && (
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => setIsCreateModalOpen(true)}
                    >
                      <i className="ri-add-line mr-1" />
                      {t.actions.create}
                    </Button>
                  )}
                </div>
              </td>
            </tr>
          )}
        </tbody>
      </table>

      {confirmEmptyTrash && (
        <ConfirmModal
          isOpen={confirmEmptyTrash}
          onClose={() => setConfirmEmptyTrash(false)}
          onConfirm={() => {
            setConfirmEmptyTrash(false);
            emptyTrash();
          }}
          title={t.profileModals.emptyTrashTitle}
          description={t.profileModals.emptyTrashDescription}
          confirmLabel={t.profileModals.emptyTrashConfirm}
          danger={true}
        />
      )}
    </div>
  );
};
