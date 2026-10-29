import React from 'react';
import { TitleBar } from './components/layout/TitleBar';
import { PrimarySidebar } from './components/layout/PrimarySidebar';
import { SecondarySidebar } from './components/layout/SecondarySidebar';
import { ProxySidebar } from './components/layout/ProxySidebar';
import { AutomationSidebar } from './components/layout/AutomationSidebar';
import { TableSidebar } from './components/layout/TableSidebar';
import { ProfilesView } from './views/ProfilesView';
import { FoldersView } from './views/FoldersView';
import { ProxiesView } from './views/ProxiesView';
import { AutomationsView } from './views/AutomationsView';
import { TablesView } from './views/TablesView';
import { ReferralView } from './views/ReferralView';
import { IntegrationsView } from './views/IntegrationsView';
import { SecurityModal } from './components/security/SecurityModal';
import { LockScreen } from './components/security/LockScreen';
import { SettingsModal } from './views/SettingsModal';
import { ReportModal } from './components/report/ReportModal';
import { OnboardingModal } from './components/onboarding/OnboardingModal';
import { CloseConfirmModal } from './components/layout/CloseConfirmModal';
import { ProxyTestModal } from './components/proxies/ProxyTestModal';
import { UpdateModal } from './components/updater/UpdateModal';
import { CamoufoxInstallModal } from './components/profiles/CamoufoxInstallModal';
import { useProfiles } from './context/ProfileContext';

export const App: React.FC = () => {
  const {
    activeTab,
    isFolderSidebarOpen,
    isAppLocked,
    testingProxyTarget,
    setTestingProxyTarget,
    isUpdateModalOpen,
    setIsUpdateModalOpen,
    updateData,
    isCamoufoxInstallModalOpen,
    setIsCamoufoxInstallModalOpen,
    handleCamoufoxInstallSuccess,
  } = useProfiles();

  // If app lock is active, show only TitleBar with window controls and LockScreen
  if (isAppLocked) {
    return (
      <div className="h-screen w-screen flex flex-col bg-background text-foreground overflow-hidden select-none">
        <TitleBar isLockScreen />
        <LockScreen />
        <CloseConfirmModal />
      </div>
    );
  }

  return (
    <div className="h-screen w-screen flex flex-col bg-background text-foreground overflow-hidden select-none">
      <TitleBar />

      <div className="flex-1 flex overflow-hidden animate-fade-in">
        <PrimarySidebar />
        {activeTab === 'profiles' && isFolderSidebarOpen && <SecondarySidebar />}
        {activeTab === 'proxies' && <ProxySidebar />}
        {activeTab === 'automations' && <AutomationSidebar />}
        {activeTab === 'tables' && <TableSidebar />}

        <main className="flex-1 h-full flex flex-col overflow-hidden bg-card">
          {activeTab === 'profiles' && <ProfilesView />}
          {activeTab === 'folders' && <FoldersView />}
          {activeTab === 'proxies' && <ProxiesView />}
          {activeTab === 'automations' && <AutomationsView />}
          {activeTab === 'tables' && <TablesView />}
          {activeTab === 'referral' && <ReferralView />}
          {activeTab === 'integrations' && <IntegrationsView />}
          {activeTab !== 'profiles' &&
            activeTab !== 'folders' &&
            activeTab !== 'proxies' &&
            activeTab !== 'automations' &&
            activeTab !== 'tables' &&
            activeTab !== 'referral' &&
            activeTab !== 'integrations' && (
              <div className="flex-1 h-full flex items-center justify-center text-[var(--muted)] text-xs">
                Em breve
              </div>
            )}
        </main>
      </div>

      {/* Global Modals */}
      <OnboardingModal />
      <SecurityModal />
      <SettingsModal />
      <ReportModal />
      <CloseConfirmModal />
      <ProxyTestModal
        isOpen={!!testingProxyTarget}
        onClose={() => setTestingProxyTarget(null)}
        target={testingProxyTarget}
      />
      <UpdateModal
        isOpen={isUpdateModalOpen}
        onClose={() => setIsUpdateModalOpen(false)}
        updateData={updateData}
      />
      <CamoufoxInstallModal
        isOpen={isCamoufoxInstallModalOpen}
        onClose={() => setIsCamoufoxInstallModalOpen(false)}
        onSuccess={handleCamoufoxInstallSuccess}
      />
    </div>
  );
};
