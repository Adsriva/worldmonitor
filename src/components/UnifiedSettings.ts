import { CANONICAL_FEEDS, INTEL_SOURCES, SOURCE_REGION_MAP } from '@/config/feeds';
import {
  PANEL_CATEGORY_MAP,
  ALL_PANELS,
  VARIANT_DEFAULTS,
  getEffectivePanelConfig,
  getVariantPanelCategories,
  isPanelEntitled,
  FREE_MAX_PANELS,
  countFreePanelCapUsage,
  isFreePanelCapCounted,
} from '@/config/panels';
import { isProUser } from '@/services/widget-store';
import { SITE_VARIANT } from '@/config/variant';
import { t } from '@/services/i18n';
import { createSettingsButton } from '@/components/settings-button';
import { confirmDialog } from '@/components/confirm-dialog';
import type { UnifiedSettingsTabId } from '@/components/settings-types';
import type { MapProvider } from '@/config/basemap';
import { escapeHtml } from '@/utils/sanitize';
import type { PanelConfig } from '@/types';
import { renderPreferences } from '@/services/preferences-content';
import { getAuthState } from '@/services/auth-state';
import { track } from '@/services/analytics';
import { isEntitled, hasFeature, onEntitlementChange, getEntitlementState } from '@/services/entitlements';
import { openBillingPortal, prereserveBillingPortalTab } from '@/services/billing';
import { listMcpClients, revokeMcpClient, fetchMcpQuota, type McpClientInfo, type McpQuota } from '@/services/mcp-clients';
import {
  acknowledgePlanLimitNotice,
  listCurrentPlanLimitNotices,
  type ApiPlanLimitNotice,
} from '@/services/api-plan-limit-notices';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';


function showToast(msg: string): void {
  document.querySelector('.toast-notification')?.remove();
  const el = document.createElement('div');
  el.className = 'toast-notification';
  el.textContent = msg;
  document.body.appendChild(el);
  requestAnimationFrame(() => el.classList.add('visible'));
  setTimeout(() => { el.classList.remove('visible'); setTimeout(() => el.remove(), 300); }, 4000);
}

export interface UnifiedSettingsConfig {
  getPanelSettings: () => Record<string, PanelConfig>;
  savePanelSettings: (panels: Record<string, PanelConfig>) => void;
  getDisabledSources: () => Set<string>;
  toggleSource: (name: string) => void;
  setSourcesEnabled: (names: string[], enabled: boolean) => void;
  getAllSourceNames: () => string[];
  getLocalizedPanelName: (key: string, fallback: string) => string;
  resetLayout: () => void;
  isDesktopApp: boolean;
  onMapProviderChange?: (provider: MapProvider) => void;
}

type TabId = UnifiedSettingsTabId;

export class UnifiedSettings {
  private overlay: HTMLElement;
  private config: UnifiedSettingsConfig;
  private activeTab: TabId = 'settings';
  private activeSourceRegion = 'all';
  private sourceFilter = '';
  private activePanelCategory = 'all';
  private panelFilter = '';
  private escapeHandler: (e: KeyboardEvent) => void;
  private prefsCleanup: (() => void) | null = null;
  private draftPanelSettings: Record<string, PanelConfig> = {};
  private panelsJustSaved = false;
  private savedTimeout: ReturnType<typeof setTimeout> | null = null;
  private confirmingClose = false;
  private planLimitNotices: ApiPlanLimitNotice[] = [];
  private planLimitNoticesLoading = false;
  // ---- Connected MCP clients tab (plan 2026-05-10-001 U9) ----
  private mcpClients: McpClientInfo[] = [];
  private mcpClientsLoading = false;
  private mcpClientsError = '';
  private mcpQuota: McpQuota | null = null;
  /** setInterval handle for quota auto-refresh; cleared on close()/destroy()/tab-switch. */
  private mcpQuotaTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribeEntitlement: (() => void) | null = null;
  // Bounded "entitlement snapshot might still arrive" window. Starts false
  // on open() when currentState is null, flips true on first snapshot OR
  // after a fallback timeout so signed-in free users aren't stranded on an
  // empty placeholder when Convex is disabled / auth times out / init
  // silently fails (all of which leave currentState === null forever — see
  // src/services/entitlements.ts:41,47,58,78).
  private entitlementReady = false;
  private entitlementReadyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(config: UnifiedSettingsConfig) {
    this.config = config;

    this.overlay = document.createElement('div');
    this.overlay.className = 'modal-overlay';
    this.overlay.id = 'unifiedSettingsModal';
    this.overlay.setAttribute('role', 'dialog');
    this.overlay.setAttribute('aria-label', t('header.settings'));

    this.resetPanelDraft();

    this.escapeHandler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') this.close();
    };

    this.overlay.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;

      if (target === this.overlay) {
        this.close();
        return;
      }

      if (target.closest('.unified-settings-close')) {
        this.close();
        return;
      }

      if (target.closest('.upgrade-pro-cta')) {
        this.handleUpgradeClick();
        return;
      }

      if (target.closest('.upgrade-to-business-btn')) {
        // Self-serve Starter→Business upgrade (#4634): open the Dodo customer
        // portal, which surfaces the prorated plan change via the product
        // collection ("Allow Subscription Updates" enabled). Same hosted open
        // path as Manage Billing — Dodo owns payment + 3DS + proration; a failed
        // charge (prevent_change) leaves the customer on Starter.
        const reservedWin = prereserveBillingPortalTab();
        void openBillingPortal(reservedWin).then((result) => {
          if (result.outcome === 'no-customer') {
            showToast(
              'Subscription is managed outside Dodo. Email support@worldmonitor.app for help.',
            );
          }
        });
        return;
      }

      if (target.closest('.manage-billing-btn')) {
        // Pre-reserve the portal tab synchronously inside the click
        // handler so the popup blocker doesn't suppress the eventual
        // window.open inside openBillingPortal (which runs after an
        // await of the Convex action).
        const reservedWin = prereserveBillingPortalTab();
        void openBillingPortal(reservedWin).then((result) => {
          // NO_CUSTOMER: user is entitled but has no Dodo customer row
          // (comp grant, restore race, or post-purge cancellation). Send
          // them somewhere actionable instead of leaving them in a
          // generic Dodo portal that won't recognise them.
          if (result.outcome === 'no-customer') {
            showToast(
              'Subscription is managed outside Dodo. Email support@worldmonitor.app for help.',
            );
          }
        });
        return;
      }

      const planNoticeAck = target.closest<HTMLElement>('[data-plan-limit-ack]');
      if (planNoticeAck?.dataset.planLimitAck) {
        void this.handleAcknowledgePlanLimitNotice(planNoticeAck.dataset.planLimitAck);
        return;
      }

      const planNoticeCta = target.closest<HTMLElement>('[data-plan-limit-cta]');
      if (planNoticeCta?.dataset.planLimitCta) {
        this.handlePlanLimitNoticeCta(planNoticeCta.dataset.planLimitCta);
        return;
      }

      const tab = target.closest<HTMLElement>('.unified-settings-tab');
      if (tab?.dataset.tab) {
        this.switchTab(tab.dataset.tab as TabId);
        return;
      }

      const panelCatPill = target.closest<HTMLElement>('[data-panel-cat]');
      if (panelCatPill?.dataset.panelCat) {
        this.activePanelCategory = panelCatPill.dataset.panelCat;
        this.panelFilter = '';
        const searchInput = this.overlay.querySelector<HTMLInputElement>('.panels-search input');
        if (searchInput) searchInput.value = '';
        this.renderPanelCategoryPills();
        this.renderPanelsTab();
        return;
      }

      if (target.closest('.panels-reset-layout')) {
        this.config.resetLayout();
        return;
      }

      if (target.closest('.panels-save-layout')) {
        this.savePanelChanges();
        return;
      }

      const panelItem = target.closest<HTMLElement>('.panel-toggle-item');
      if (panelItem?.dataset.panel) {
        if (panelItem.dataset.proLocked) {
          window.open('/pro', '_blank', 'noopener,noreferrer');
          return;
        }
        this.toggleDraftPanel(panelItem.dataset.panel);
        return;
      }

      const sourceItem = target.closest<HTMLElement>('.source-toggle-item');
      if (sourceItem?.dataset.source) {
        this.config.toggleSource(sourceItem.dataset.source);
        this.renderSourcesGrid();
        this.updateSourcesCounter();
        return;
      }

      const pill = target.closest<HTMLElement>('.unified-settings-region-pill');
      if (pill?.dataset.region) {
        this.activeSourceRegion = pill.dataset.region;
        this.sourceFilter = '';
        const searchInput = this.overlay.querySelector<HTMLInputElement>('.sources-search input');
        if (searchInput) searchInput.value = '';
        this.renderRegionPills();
        this.renderSourcesGrid();
        this.updateSourcesCounter();
        return;
      }

      if (target.closest('.sources-select-all')) {
        const visible = this.getVisibleSourceNames();
        this.config.setSourcesEnabled(visible, true);
        this.renderSourcesGrid();
        this.updateSourcesCounter();
        return;
      }

      if (target.closest('.sources-select-none')) {
        const visible = this.getVisibleSourceNames();
        this.config.setSourcesEnabled(visible, false);
        this.renderSourcesGrid();
        this.updateSourcesCounter();
        return;
      }

      const mcpRevokeBtn = target.closest<HTMLElement>('.mcp-clients-revoke-btn');
      if (mcpRevokeBtn?.dataset.tokenId) {
        void this.handleRevokeMcpClient(mcpRevokeBtn.dataset.tokenId);
        return;
      }

      const mcpCopyUrlBtn = target.closest<HTMLElement>('.mcp-clients-copy-url-btn');
      if (mcpCopyUrlBtn?.dataset.copyValue) {
        const value = mcpCopyUrlBtn.dataset.copyValue;
        // navigator.clipboard is async + can reject (insecure context, perms);
        // fall back gracefully so the button never silently no-ops.
        const showCopied = () => {
          mcpCopyUrlBtn.textContent = 'Copied!';
          setTimeout(() => { mcpCopyUrlBtn.textContent = 'Copy URL'; }, 1500);
        };
        if (navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(value).then(showCopied).catch(() => {
            mcpCopyUrlBtn.textContent = 'Copy failed';
            setTimeout(() => { mcpCopyUrlBtn.textContent = 'Copy URL'; }, 1500);
          });
        } else {
          mcpCopyUrlBtn.textContent = 'Copy unavailable';
          setTimeout(() => { mcpCopyUrlBtn.textContent = 'Copy URL'; }, 1500);
        }
        return;
      }
    });

    this.overlay.addEventListener('input', (e) => {
      const target = e.target as HTMLInputElement;
      if (target.closest('.panels-search')) {
        this.panelFilter = target.value;
        this.renderPanelsTab();
      } else if (target.closest('.sources-search')) {
        this.sourceFilter = target.value;
        this.renderSourcesGrid();
        this.updateSourcesCounter();
      }
    });

    this.render();
    document.body.appendChild(this.overlay);
  }

  public open(tab?: TabId): void {
    if (tab) this.activeTab = tab;
    this.resetPanelDraft();
    // Seed entitlementReady BEFORE render() so the first paint of
    // renderUpgradeSection branches on the current snapshot state, not the
    // stale value left over from a previous open/close cycle.
    this.entitlementReady = getEntitlementState() !== null;
    this.render();
    this.overlay.classList.add('active');
    localStorage.setItem('wm-settings-open', '1');
    document.addEventListener('keydown', this.escapeHandler);
    track('settings-open', { tab: tab ?? 'default' });

    // Re-render API Keys panel when entitlements arrive (cold-load race:
    // hasFeature('apiAccess') returns false until the Convex subscription
    // delivers data, so a paid API Starter user sees the upgrade CTA briefly).
    this.unsubscribeEntitlement?.();
    this.unsubscribeEntitlement = onEntitlementChange(() => {
      this.entitlementReady = true;
      this.replaceUpgradeSection();
    });
    // Bounded fallback: the entitlement listener can legitimately never
    // fire (no VITE_CONVEX_URL, Convex API fails to load, waitForConvexAuth
    // times out at 10s, or init throws — see entitlements.ts:41,47,58,78).
    // Without this timer, the signed-in-free branch of renderUpgradeSection
    // would show a blank placeholder for the entire session. 12s > the 10s
    // auth timeout so the healthy-but-slow path lands on the real state;
    // any later path falls back to "Upgrade to Pro" with handleUpgradeClick
    // defensively re-checking isEntitled() at click time.
    if (this.entitlementReadyTimer) clearTimeout(this.entitlementReadyTimer);
    if (!this.entitlementReady) {
      this.entitlementReadyTimer = setTimeout(() => {
        this.entitlementReadyTimer = null;
        if (this.entitlementReady) return;
        this.entitlementReady = true;
        this.replaceUpgradeSection();
      }, 12_000);
    }
  }

  /**
   * Swap the .upgrade-pro-section wrapper in place. Click handlers are
   * delegated at overlay level, so replacing the node needs no rebind.
   */
  private replaceUpgradeSection(): void {
    const upgradeSection = this.overlay.querySelector('.upgrade-pro-section');
    if (!upgradeSection) return;
    const fresh = document.createElement('template');
    setTrustedHtml(fresh, trustedHtml(this.renderUpgradeSection().trim(), "legacy direct innerHTML migration"));
    const next = fresh.content.firstElementChild;
    if (next) upgradeSection.replaceWith(next);
  }

  public close(): void {
    // Unsaved panel changes → confirm before tearing down. The confirm is a
    // non-blocking in-app dialog (#4559): close() stays synchronous (8 callers)
    // and defers teardown to the user's choice instead of a blocking confirm().
    if (this.hasPendingPanelChanges()) {
      if (this.confirmingClose) return; // a confirm is already on screen
      this.confirmingClose = true;
      void confirmDialog({ message: t('header.unsavedChanges') }).then((discard) => {
        this.confirmingClose = false;
        if (discard) this.teardownSettings();
      });
      return;
    }
    this.teardownSettings();
  }

  private teardownSettings(): void {
    this.overlay.classList.remove('active');
    this.prefsCleanup?.();
    this.prefsCleanup = null;
    this.unsubscribeEntitlement?.();
    this.unsubscribeEntitlement = null;
    if (this.entitlementReadyTimer) {
      clearTimeout(this.entitlementReadyTimer);
      this.entitlementReadyTimer = null;
    }
    this.stopMcpQuotaPolling();
    this.resetPanelDraft();
    localStorage.removeItem('wm-settings-open');
    document.removeEventListener('keydown', this.escapeHandler);
  }

  public refreshPanelToggles(): void {
    this.resetPanelDraft();
    if (this.activeTab === 'panels') this.renderPanelsTab();
  }

  public getButton(): HTMLButtonElement {
    return createSettingsButton(() => this.open());
  }

  public destroy(): void {
    if (this.savedTimeout) clearTimeout(this.savedTimeout);
    this.prefsCleanup?.();
    this.prefsCleanup = null;
    this.unsubscribeEntitlement?.();
    this.unsubscribeEntitlement = null;
    // Mirror close() — without this, a destroy() during the 12s fallback
    // window leaves the timer live; it fires after teardown and calls
    // replaceUpgradeSection() against a detached overlay (no-op via the
    // querySelector early return, but a stray async callback + DOM
    // reference alive longer than intended).
    if (this.entitlementReadyTimer) {
      clearTimeout(this.entitlementReadyTimer);
      this.entitlementReadyTimer = null;
    }
    this.stopMcpQuotaPolling();
    document.removeEventListener('keydown', this.escapeHandler);
    this.overlay.remove();
  }

  private render(): void {
    this.prefsCleanup?.();
    this.prefsCleanup = null;

    const tabClass = (id: TabId) => `unified-settings-tab${this.activeTab === id ? ' active' : ''}`;
    const isSignedIn = !this.config.isDesktopApp && (getAuthState().user !== null);
    const prefs = renderPreferences({
      isDesktopApp: this.config.isDesktopApp,
      onMapProviderChange: this.config.onMapProviderChange,
      isSignedIn,
    });
    setTrustedHtml(this.overlay, trustedHtml(`
      <div class="modal unified-settings-modal">
        <div class="modal-header">
          <span class="modal-title">${t('header.settings')}</span>
          <button class="modal-close unified-settings-close" aria-label="Close">\u00d7</button>
        </div>
        <div class="unified-settings-tabs" role="tablist" aria-label="Settings">
          <button class="${tabClass('settings')}" data-tab="settings" role="tab" aria-selected="${this.activeTab === 'settings'}" id="us-tab-settings" aria-controls="us-tab-panel-settings">${t('header.tabSettings')}</button>
          <button class="${tabClass('panels')}" data-tab="panels" role="tab" aria-selected="${this.activeTab === 'panels'}" id="us-tab-panels" aria-controls="us-tab-panel-panels">${t('header.tabPanels')}</button>
          <button class="${tabClass('sources')}" data-tab="sources" role="tab" aria-selected="${this.activeTab === 'sources'}" id="us-tab-sources" aria-controls="us-tab-panel-sources">${t('header.tabSources')}</button>
          ${hasFeature('mcpAccess') ? `<button class="${tabClass('mcp-clients')}" data-tab="mcp-clients" role="tab" aria-selected="${this.activeTab === 'mcp-clients'}" id="us-tab-mcp-clients" aria-controls="us-tab-panel-mcp-clients">MCP Clients <span class="panel-pro-badge">PRO</span></button>` : ''}
        </div>
        <div class="unified-settings-tab-panel${this.activeTab === 'settings' ? ' active' : ''}" data-panel-id="settings" id="us-tab-panel-settings" role="tabpanel" aria-labelledby="us-tab-settings">
          ${prefs.html}
          ${this.renderUpgradeSection()}
        </div>
        <div class="unified-settings-tab-panel${this.activeTab === 'panels' ? ' active' : ''}" data-panel-id="panels" id="us-tab-panel-panels" role="tabpanel" aria-labelledby="us-tab-panels">
          <div class="unified-settings-region-wrapper">
            <div class="unified-settings-region-bar" id="usPanelCatBar"></div>
          </div>
          <div class="panels-search">
            <input type="text" placeholder="${t('header.filterPanels')}" value="${escapeHtml(this.panelFilter)}" />
          </div>
          <div class="panel-toggle-grid" id="usPanelToggles"></div>
          <div class="panels-footer">
            <span class="panels-status" id="usPanelsStatus" aria-live="polite"></span>
            <button class="panels-save-layout">${t('modals.story.save')}</button>
            <button class="panels-reset-layout" title="${t('header.resetLayoutTooltip')}" aria-label="${t('header.resetLayoutTooltip')}">${t('header.resetLayout')}</button>
          </div>
        </div>
        <div class="unified-settings-tab-panel${this.activeTab === 'sources' ? ' active' : ''}" data-panel-id="sources" id="us-tab-panel-sources" role="tabpanel" aria-labelledby="us-tab-sources">
          <div class="unified-settings-region-wrapper">
            <div class="unified-settings-region-bar" id="usRegionBar"></div>
          </div>
          <div class="sources-search">
            <input type="text" placeholder="${t('header.filterSources')}" value="${escapeHtml(this.sourceFilter)}" />
          </div>
          <div class="sources-toggle-grid" id="usSourceToggles"></div>
          <div class="sources-footer">
            <span class="sources-counter" id="usSourcesCounter"></span>
            <button class="sources-select-all">${t('common.selectAll')}</button>
            <button class="sources-select-none">${t('common.selectNone')}</button>
          </div>
        </div>
        ${hasFeature('mcpAccess') ? `
        <div class="unified-settings-tab-panel${this.activeTab === 'mcp-clients' ? ' active' : ''}" data-panel-id="mcp-clients" id="us-tab-panel-mcp-clients" role="tabpanel" aria-labelledby="us-tab-mcp-clients">
          ${this.renderMcpClientsContent()}
        </div>
        ` : ''}
      </div>
    `, "legacy direct innerHTML migration"));

    const settingsPanel = this.overlay.querySelector('#us-tab-panel-settings');
    if (settingsPanel) {
      this.prefsCleanup = prefs.attach(settingsPanel as HTMLElement);
    }

    const closeBtn = this.overlay.querySelector<HTMLButtonElement>('.unified-settings-close');
    if (closeBtn) {
      closeBtn.addEventListener('click', (e) => {
        e.preventDefault();
        this.close();
      });
    }

    this.renderPanelCategoryPills();
    this.renderPanelsTab();
    this.renderRegionPills();
    this.renderSourcesGrid();
    this.updateSourcesCounter();

    if (this.activeTab === 'mcp-clients') {
      void this.loadPlanLimitNotices();
    }
    if (this.activeTab === 'mcp-clients' && getAuthState().user && hasFeature('mcpAccess')) {
      void this.loadMcpClients();
      this.startMcpQuotaPolling();
    }
  }

  private switchTab(tab: TabId): void {
    this.activeTab = tab;

    this.overlay.querySelectorAll('.unified-settings-tab').forEach(el => {
      const isActive = (el as HTMLElement).dataset.tab === tab;
      el.classList.toggle('active', isActive);
      el.setAttribute('aria-selected', String(isActive));
    });

    this.overlay.querySelectorAll('.unified-settings-tab-panel').forEach(el => {
      el.classList.toggle('active', (el as HTMLElement).dataset.panelId === tab);
    });

    if (tab === 'mcp-clients' && getAuthState().user && hasFeature('mcpAccess')) {
      void this.loadPlanLimitNotices();
      void this.loadMcpClients();
      this.startMcpQuotaPolling();
    } else {
      // Stop polling when switching away — no need to keep the timer running
      // for a hidden tab.
      this.stopMcpQuotaPolling();
    }
  }

  private renderUpgradeSection(): string {
    // Local self-hosted build: Pro upsell section disabled.
    return '';
  }

  private handleUpgradeClick(): void {
    // Defense in depth: the upgrade CTA can only be clicked when either (a)
    // the user is genuinely free-tier, or (b) the 12s fallback timer fired
    // before the Convex snapshot arrived. In (b), the snapshot might land
    // AFTER the timer but BEFORE the click — re-check isEntitled() here so
    // a late-arriving "you're a paying user" state routes to the billing
    // portal instead of triggering /api/create-checkout against an active
    // subscription (which would 409 and re-enter the duplicate_subscription
    // → getCustomerPortalUrl cascade this PR is trying to eliminate).
    if (isEntitled()) {
      this.close();
      const reservedWin = prereserveBillingPortalTab();
      void openBillingPortal(reservedWin).then((result) => {
        if (result.outcome === 'no-customer') {
          showToast(
            'Subscription is managed outside Dodo. Email support@worldmonitor.app for help.',
          );
        }
      });
      return;
    }
    this.close();
    if (this.config.isDesktopApp) {
      window.open('https://worldmonitor.app/pro', '_blank', 'noopener,noreferrer');
      return;
    }
    import('@/services/checkout').then(m => import('@/config/products').then(p => m.startCheckout(p.DEFAULT_UPGRADE_PRODUCT))).catch(() => {
      window.open('https://worldmonitor.app/pro', '_blank', 'noopener,noreferrer');
    });
  }

  private categoryMatchesVariant(catDef: { variants?: string[] }): boolean {
    return !catDef.variants || catDef.variants.includes(SITE_VARIANT);
  }

  private getAvailablePanelCategories(): Array<{ key: string; label: string }> {
    return [
      { key: 'all', label: t('header.sourceRegionAll') },
      ...getVariantPanelCategories(this.config.getPanelSettings(), SITE_VARIANT)
        .map(({ key, labelKey }) => ({ key, label: t(labelKey) })),
    ];
  }

  private getVisiblePanelEntries(): Array<[string, PanelConfig]> {
    const panelSettings = this.draftPanelSettings;
    let entries = Object.entries(panelSettings)
      .filter(([key]) => key !== 'runtime-config' || this.config.isDesktopApp)
      .filter(([key]) => !key.startsWith('cw-'))
      // Local self-hosted build: never list Pro-gated panels — there's no
      // upgrade path here, so a locked tile would be a dead end.
      .filter(([key]) => (ALL_PANELS[key] ? getEffectivePanelConfig(key, SITE_VARIANT) : panelSettings[key])?.premium !== 'locked');

    if (this.activePanelCategory !== 'all') {
      const catDef = PANEL_CATEGORY_MAP[this.activePanelCategory];
      if (catDef) {
        if (!this.categoryMatchesVariant(catDef)) {
          return [];
        }
        const allowed = new Set(catDef.panelKeys);
        entries = entries.filter(([key]) => allowed.has(key));
      }
    }

    if (this.panelFilter) {
      const lower = this.panelFilter.toLowerCase();
      entries = entries.filter(([key, panel]) =>
        key.toLowerCase().includes(lower) ||
        panel.name.toLowerCase().includes(lower) ||
        this.config.getLocalizedPanelName(key, panel.name).toLowerCase().includes(lower)
      );
    }

    return entries;
  }

  private renderPanelCategoryPills(): void {
    const bar = this.overlay.querySelector('#usPanelCatBar');
    if (!bar) return;

    const categories = this.getAvailablePanelCategories();
    setTrustedHtml(bar, trustedHtml(categories.map(c =>
      `<button class="unified-settings-region-pill${this.activePanelCategory === c.key ? ' active' : ''}" data-panel-cat="${c.key}">${escapeHtml(c.label)}</button>`
    ).join(''), "legacy direct innerHTML migration"));
  }

  private renderPanelsTab(): void {
    const container = this.overlay.querySelector('#usPanelToggles');
    if (!container) return;

    const savedSettings = this.config.getPanelSettings();
    const pro = isProUser();
    const entries = this.getVisiblePanelEntries();
    setTrustedHtml(container, trustedHtml(entries.map(([key, panel]) => {
      // Preserve saved config for dynamic cw-* panels; unknown keys should not
      // collapse to getEffectivePanelConfig's disabled synthetic fallback.
      const resolvedPanel = ALL_PANELS[key] ? getEffectivePanelConfig(key, SITE_VARIANT) : panel;
      const entitled = isPanelEntitled(key, resolvedPanel, pro);
      const locked = !entitled;
      const changed = !locked && savedSettings[key]?.enabled !== panel.enabled;
      const displayName = this.config.getLocalizedPanelName(key, resolvedPanel.name ?? panel.name);
      return `
        <div class="panel-toggle-item ${panel.enabled && !locked ? 'active' : ''}${changed ? ' changed' : ''}${locked ? ' pro-locked' : ''}" data-panel="${escapeHtml(key)}" aria-pressed="${panel.enabled && !locked}" ${locked ? 'data-pro-locked="1"' : ''}>
          <div class="panel-toggle-checkbox">${panel.enabled && !locked ? '\u2713' : ''}${locked ? '\uD83D\uDD12' : ''}</div>
          <span class="panel-toggle-label">${escapeHtml(displayName)}</span>
          ${(locked || resolvedPanel.premium) ? '<span class="panel-toggle-pro-badge">PRO</span>' : ''}
        </div>
      `;
    }).join(''), "legacy direct innerHTML migration"));

    this.updatePanelsFooter();
  }

  private clonePanelSettings(source: Record<string, PanelConfig> = this.config.getPanelSettings()): Record<string, PanelConfig> {
    const cloned: Record<string, PanelConfig> = Object.fromEntries(
      Object.entries(source).map(([key, panel]) => [key, { ...panel }]),
    );
    const variantDefaults = new Set(VARIANT_DEFAULTS[SITE_VARIANT] ?? []);
    for (const key of Object.keys(ALL_PANELS)) {
      if (!(key in cloned)) {
        cloned[key] = { ...getEffectivePanelConfig(key, SITE_VARIANT), enabled: variantDefaults.has(key) };
      }
    }
    return cloned;
  }

  private resetPanelDraft(): void {
    this.draftPanelSettings = this.clonePanelSettings();
    this.panelsJustSaved = false;
  }

  private hasPendingPanelChanges(): boolean {
    const savedSettings = this.config.getPanelSettings();
    return Object.entries(this.draftPanelSettings).some(([key, panel]) => savedSettings[key]?.enabled !== panel.enabled);
  }

  private toggleDraftPanel(key: string): void {
    const panel = this.draftPanelSettings[key];
    if (!panel) return;
    // Preserve saved config for dynamic cw-* panels; unknown keys should not
    // collapse to getEffectivePanelConfig's disabled synthetic fallback.
    const resolvedPanel = ALL_PANELS[key] ? getEffectivePanelConfig(key, SITE_VARIANT) : panel;
    if (!panel.enabled && !isPanelEntitled(key, resolvedPanel, isProUser())) return;
    if (!panel.enabled && !isProUser() && isFreePanelCapCounted(key)) {
      const enabledCount = countFreePanelCapUsage(this.draftPanelSettings);
      if (enabledCount >= FREE_MAX_PANELS) {
        showToast(t('modals.settingsWindow.freePanelLimit', { max: String(FREE_MAX_PANELS) }));
        return;
      }
    }
    panel.enabled = !panel.enabled;
    this.panelsJustSaved = false;
    this.renderPanelsTab();
  }

  private savePanelChanges(): void {
    if (!this.hasPendingPanelChanges()) return;
    this.config.savePanelSettings(Object.fromEntries(Object.entries(this.draftPanelSettings).map(([k, v]) => [k, { ...v }])));
    this.draftPanelSettings = this.clonePanelSettings();
    this.panelsJustSaved = true;
    this.renderPanelsTab();
    if (this.savedTimeout) clearTimeout(this.savedTimeout);
    this.savedTimeout = setTimeout(() => {
      this.panelsJustSaved = false;
      this.savedTimeout = null;
      this.updatePanelsFooter();
    }, 2000);
  }

  private updatePanelsFooter(): void {
    const status = this.overlay.querySelector<HTMLElement>('#usPanelsStatus');
    const saveButton = this.overlay.querySelector<HTMLButtonElement>('.panels-save-layout');
    const hasPendingChanges = this.hasPendingPanelChanges();

    if (saveButton) {
      saveButton.disabled = !hasPendingChanges;
    }

    if (status) {
      status.textContent = this.panelsJustSaved ? t('modals.settingsWindow.saved') : '';
      status.classList.toggle('visible', this.panelsJustSaved);
    }
  }

  private getAvailableRegions(): Array<{ key: string; label: string }> {
    // A region pill shows when at least one of its sources is actually being
    // loaded — getAllSourceNames() covers the active preset PLUS any cross-
    // variant panels the user enabled, so customized-in regions appear too.
    const allowed = new Set(this.config.getAllSourceNames());
    const regions: Array<{ key: string; label: string }> = [
      { key: 'all', label: t('header.sourceRegionAll') }
    ];

    for (const [regionKey, regionDef] of Object.entries(SOURCE_REGION_MAP)) {
      if (regionKey === 'intel') {
        if (INTEL_SOURCES.length > 0) {
          regions.push({ key: regionKey, label: t(regionDef.labelKey) });
        }
        continue;
      }
      const hasFeeds = regionDef.feedKeys.some(fk =>
        (CANONICAL_FEEDS[fk] ?? []).some(f => allowed.has(f.name)));
      if (hasFeeds) {
        regions.push({ key: regionKey, label: t(regionDef.labelKey) });
      }
    }

    return regions;
  }

  private getSourcesByRegion(): Map<string, string[]> {
    const map = new Map<string, string[]>();
    // Resolve region membership from CANONICAL_FEEDS (the all-variant union),
    // then intersect with the sources actually loaded — getAllSourceNames()
    // already covers the active preset + any custom panels the user enabled —
    // so a customized-in panel's sources show under their proper region pill,
    // not just the 'all' view.
    const allowed = new Set(this.config.getAllSourceNames());

    for (const [regionKey, regionDef] of Object.entries(SOURCE_REGION_MAP)) {
      const sources: string[] = [];
      if (regionKey === 'intel') {
        INTEL_SOURCES.forEach(f => sources.push(f.name));
      } else {
        for (const fk of regionDef.feedKeys) {
          for (const f of CANONICAL_FEEDS[fk] ?? []) {
            if (allowed.has(f.name)) sources.push(f.name);
          }
        }
      }
      if (sources.length > 0) {
        map.set(regionKey, sources.sort((a, b) => a.localeCompare(b)));
      }
    }

    return map;
  }

  private getVisibleSourceNames(): string[] {
    let sources: string[];
    if (this.activeSourceRegion === 'all') {
      sources = this.config.getAllSourceNames();
    } else {
      const byRegion = this.getSourcesByRegion();
      sources = byRegion.get(this.activeSourceRegion) || [];
    }

    if (this.sourceFilter) {
      const lower = this.sourceFilter.toLowerCase();
      sources = sources.filter(s => s.toLowerCase().includes(lower));
    }

    return sources;
  }

  private renderRegionPills(): void {
    const bar = this.overlay.querySelector('#usRegionBar');
    if (!bar) return;

    const regions = this.getAvailableRegions();
    setTrustedHtml(bar, trustedHtml(regions.map(r =>
      `<button class="unified-settings-region-pill${this.activeSourceRegion === r.key ? ' active' : ''}" data-region="${r.key}">${escapeHtml(r.label)}</button>`
    ).join(''), "legacy direct innerHTML migration"));
  }

  private renderSourcesGrid(): void {
    const container = this.overlay.querySelector('#usSourceToggles');
    if (!container) return;

    const sources = this.getVisibleSourceNames();
    const disabled = this.config.getDisabledSources();

    setTrustedHtml(container, trustedHtml(sources.map(source => {
      const isEnabled = !disabled.has(source);
      const escaped = escapeHtml(source);
      return `
        <div class="source-toggle-item ${isEnabled ? 'active' : ''}" data-source="${escaped}">
          <div class="source-toggle-checkbox">${isEnabled ? '\u2713' : ''}</div>
          <span class="source-toggle-label">${escaped}</span>
        </div>
      `;
    }).join(''), "legacy direct innerHTML migration"));
  }

  private updateSourcesCounter(): void {
    const counter = this.overlay.querySelector('#usSourcesCounter');
    if (!counter) return;

    const disabled = this.config.getDisabledSources();
    const allSources = this.config.getAllSourceNames();
    const enabledTotal = allSources.length - disabled.size;

    counter.textContent = t('header.sourcesEnabled', { enabled: String(enabledTotal), total: String(allSources.length) });
  }

  private async loadPlanLimitNotices(): Promise<void> {
    if (!getAuthState().user || this.planLimitNoticesLoading) return;
    this.planLimitNoticesLoading = true;
    try {
      this.planLimitNotices = await listCurrentPlanLimitNotices();
    } catch (err) {
      console.warn('[settings] Failed to load API plan-limit notices:', err);
      this.planLimitNotices = [];
    } finally {
      this.planLimitNoticesLoading = false;
      this.renderPlanLimitNoticeBlocks();
    }
  }

  private renderPlanLimitNoticeBlocks(): void {
    const html = this.renderPlanLimitNotices();
    this.overlay.querySelectorAll<HTMLElement>('[data-plan-limit-notices]').forEach((el) => {
      setTrustedHtml(el, trustedHtml(html, "legacy direct innerHTML migration"));
    });
  }

  private planLimitDimensionLabel(dimension: ApiPlanLimitNotice['dimension']): string {
    switch (dimension) {
      case 'api_daily_requests': return 'Daily API requests';
      case 'api_minute_burst': return 'API burst traffic';
      case 'mcp_daily_calls': return 'Daily MCP calls';
      case 'mcp_minute_burst': return 'MCP burst traffic';
    }
  }

  private planLimitStateLabel(state: ApiPlanLimitNotice['state']): string {
    if (state === 'warning') return 'Nearing plan limit';
    if (state === 'sustained_burst') return 'Burst limit exceeded';
    return 'Plan limit exceeded';
  }

  private renderPlanLimitNotices(): string {
    if (this.planLimitNotices.length === 0) return '';
    const nf = new Intl.NumberFormat();
    return `
      <div class="api-plan-limit-notices" aria-live="polite">
        ${this.planLimitNotices.map((notice) => {
          const limit = notice.limit == null ? 'unlimited' : nf.format(notice.limit);
          const usage = nf.format(notice.usage);
          const ratio = notice.usageRatio == null ? '' : ` (${Math.round(notice.usageRatio * 100)}%)`;
          const cta = notice.ctaKind === 'contact_support'
            ? 'Contact support'
            : notice.ctaKind === 'billing_portal'
            ? 'Manage billing'
            : notice.ctaKind === 'checkout'
            ? 'Upgrade'
            : '';
          return `
            <div class="api-plan-limit-notice ${escapeHtml(notice.state)}">
              <div class="api-plan-limit-notice-main">
                <div class="api-plan-limit-notice-title">${escapeHtml(this.planLimitStateLabel(notice.state))}</div>
                <div class="api-plan-limit-notice-body">
                  ${escapeHtml(this.planLimitDimensionLabel(notice.dimension))}: ${escapeHtml(usage)} used / ${escapeHtml(limit)} included${escapeHtml(ratio)} in ${escapeHtml(notice.windowKey)}.
                  You can upgrade for more room or reduce traffic to stay on this plan.
                </div>
              </div>
              <div class="api-plan-limit-notice-actions">
                ${cta ? `<button class="btn btn-primary api-plan-limit-notice-cta" data-plan-limit-cta="${escapeHtml(notice._id)}">${escapeHtml(cta)}</button>` : ''}
                <button class="btn btn-ghost api-plan-limit-notice-ack" data-plan-limit-ack="${escapeHtml(notice._id)}">Dismiss</button>
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `;
  }

  private async handleAcknowledgePlanLimitNotice(noticeId: string): Promise<void> {
    try {
      await acknowledgePlanLimitNotice(noticeId);
      this.planLimitNotices = this.planLimitNotices.filter((notice) => notice._id !== noticeId);
      this.renderPlanLimitNoticeBlocks();
    } catch (err) {
      console.warn('[settings] Failed to acknowledge API plan-limit notice:', err);
      showToast('Could not dismiss this notice. Try again.');
    }
  }

  private handlePlanLimitNoticeCta(noticeId: string): void {
    const notice = this.planLimitNotices.find((item) => item._id === noticeId);
    if (!notice) return;
    if (notice.ctaKind === 'billing_portal') {
      const reservedWin = prereserveBillingPortalTab();
      void openBillingPortal(reservedWin).then((result) => {
        if (result.outcome === 'no-customer') {
          showToast('Subscription is managed outside Dodo. Email support@worldmonitor.app for help.');
        }
      });
      return;
    }
    if (notice.ctaKind === 'checkout') {
      // Never send an active subscriber to a fresh checkout. The upgrade target
      // (api_starter) sits in a DIFFERENT tierGroup than an existing Pro sub, and
      // getCheckoutBlockingSubscription only blocks a same-tierGroup duplicate
      // (#4797) — so startCheckout would STACK a second live subscription and
      // double-charge. Route entitled users to the billing portal instead (same
      // precedent as handleUpgradeClick); its no-customer outcome surfaces the
      // support path for a subscription managed outside Dodo.
      if (isEntitled()) {
        const reservedWin = prereserveBillingPortalTab();
        void openBillingPortal(reservedWin).then((result) => {
          if (result.outcome === 'no-customer') {
            showToast('Subscription is managed outside Dodo. Email support@worldmonitor.app for help.');
          }
        });
        return;
      }
      this.close();
      import('@/services/checkout').then(m => import('@/config/products').then((p) => {
        const product = notice.upgradeTargetPlanKey === 'api_starter'
          ? p.DODO_PRODUCTS.API_STARTER_MONTHLY
          : p.DODO_PRODUCTS.PRO_MONTHLY;
        return m.startCheckout(product);
      })).catch(() => {
        window.open('https://worldmonitor.app/pro', '_blank', 'noopener,noreferrer');
      });
      return;
    }
    if (notice.ctaKind === 'contact_support') {
      window.location.href = `mailto:support@worldmonitor.app?subject=${encodeURIComponent('WorldMonitor API plan limit upgrade')}`;
    }
  }

  // ---------------------------------------------------------------------------
  // Connected MCP clients tab (plan 2026-05-10-001 U9)
  //
  // Distinct from the API Keys tab above (gated on `apiAccess`). This tab is
  // gated on `mcpAccess` so Pro users (where `apiAccess === false`) see ONLY
  // this tab. API Starter+ users (`apiAccess && mcpAccess`) see BOTH tabs;
  // they manage independent surfaces (manual API keys vs auto-issued OAuth
  // tokens for Claude Desktop / Cursor / etc).
  // ---------------------------------------------------------------------------

  private renderMcpClientsContent(): string {
    const authState = getAuthState();

    if (!authState.user) {
      const lockIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0110 0v4"/></svg>`;
      return `
        <div class="panel-locked-state">
          <div class="panel-locked-icon">${lockIcon}</div>
          <div class="panel-locked-desc">Sign in to manage connected MCP clients</div>
        </div>`;
    }

    if (!hasFeature('mcpAccess')) {
      // Defensive — if the user lost mcpAccess (subscription lapsed) but the
      // tab was still rendered, show an upgrade CTA. Normal flow hides the
      // tab entirely.
      const upgradeIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="16 12 12 8 8 12"/><line x1="12" y1="16" x2="12" y2="8"/></svg>`;
      return `
        <div class="panel-locked-state">
          <div class="panel-locked-icon">${upgradeIcon}</div>
          <div class="panel-locked-desc">Connect Claude Desktop and other AI clients to your WorldMonitor account.</div>
        </div>`;
    }

    return `
      <div class="mcp-clients-section">
        <div data-plan-limit-notices>${this.renderPlanLimitNotices()}</div>
        <div class="mcp-clients-header">
          <p class="mcp-clients-desc">Connect Claude Desktop, Cursor, and other AI clients to your WorldMonitor account. Each client gets its own credential — revoke any time.</p>
        </div>
        <div class="mcp-clients-quota" id="usMcpQuota" aria-live="polite">${this.renderMcpQuotaText()}</div>
        <div class="mcp-clients-error" id="usMcpClientsError" style="display:none;"></div>
        <div class="mcp-clients-list" id="usMcpClientsList">
          <div class="mcp-clients-loading">Loading...</div>
        </div>
      </div>`;
  }

  private renderMcpQuotaText(): string {
    const q = this.mcpQuota;
    if (!q) {
      return `<span class="mcp-clients-quota-loading">Loading quota...</span>`;
    }
    const reset = this.formatQuotaReset(q.resetsAt);
    return `<span class="mcp-clients-quota-label">MCP daily quota:</span>
      <strong>${q.used} / ${q.limit}</strong>
      <span class="mcp-clients-quota-reset">used today, resets ${escapeHtml(reset)}</span>`;
  }

  private formatQuotaReset(iso: string): string {
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return 'at next UTC midnight';
    const ms = ts - Date.now();
    if (ms <= 0) return 'momentarily';
    const totalSec = Math.floor(ms / 1000);
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    if (hrs > 0) return `in ${hrs}h ${mins}m`;
    if (mins > 0) return `in ${mins}m`;
    return 'in under a minute';
  }

  private async loadMcpClients(): Promise<void> {
    this.mcpClientsLoading = true;
    this.mcpClientsError = '';
    this.renderMcpClientsList();

    try {
      this.mcpClients = await listMcpClients();
    } catch (err) {
      this.mcpClientsError = err instanceof Error ? err.message : 'Failed to load MCP clients';
    } finally {
      this.mcpClientsLoading = false;
      this.renderMcpClientsList();
    }

    // Kick a fresh quota fetch alongside the list so the user sees current
    // numbers immediately on tab open (the polling timer takes 30s otherwise).
    void this.refreshMcpQuota();
  }

  private async refreshMcpQuota(): Promise<void> {
    try {
      this.mcpQuota = await fetchMcpQuota();
    } catch {
      // fetchMcpQuota already returns sane fallbacks, but defensive catch.
      this.mcpQuota = null;
    }
    this.renderMcpQuotaInPlace();
  }

  private renderMcpQuotaInPlace(): void {
    const el = this.overlay.querySelector<HTMLElement>('#usMcpQuota');
    if (el) setTrustedHtml(el, trustedHtml(this.renderMcpQuotaText(), "legacy direct innerHTML migration"));
  }

  /**
   * Auto-refresh the quota counter every 30s while the tab is visible.
   * Cleared on tab-switch, close(), and destroy() — see stopMcpQuotaPolling.
   */
  private startMcpQuotaPolling(): void {
    if (this.mcpQuotaTimer) return; // idempotent
    this.mcpQuotaTimer = setInterval(() => {
      // Skip silently if the tab is no longer visible — can happen if the
      // overlay was hidden via display:none rather than full destroy().
      if (this.activeTab !== 'mcp-clients') return;
      void this.refreshMcpQuota();
    }, 30_000);
  }

  private stopMcpQuotaPolling(): void {
    if (this.mcpQuotaTimer) {
      clearInterval(this.mcpQuotaTimer);
      this.mcpQuotaTimer = null;
    }
  }

  private async handleRevokeMcpClient(tokenId: string): Promise<void> {
    const client = this.mcpClients.find(c => c.id === tokenId);
    const label = client?.name?.trim() ? `"${client.name}"` : 'this client';
    if (!confirm(`Revoke ${label}? The connected AI client will need to re-authorize before its next request.`)) return;

    try {
      await revokeMcpClient(tokenId);
      // Refresh both list (Convex query result cached locally) and quota
      // (revoke does not change the daily counter, but the user might have
      // crossed the boundary while the modal was open).
      await this.loadMcpClients();
    } catch (err) {
      this.mcpClientsError = err instanceof Error ? err.message : 'Failed to revoke MCP client';
      this.renderMcpClientsError();
    }
  }

  private renderMcpClientsError(): void {
    const el = this.overlay.querySelector<HTMLElement>('#usMcpClientsError');
    if (!el) return;
    if (this.mcpClientsError) {
      el.style.display = 'block';
      el.textContent = this.mcpClientsError;
    } else {
      el.style.display = 'none';
      el.textContent = '';
    }
  }

  private renderMcpClientsList(): void {
    const container = this.overlay.querySelector('#usMcpClientsList');
    if (!container) return;

    if (this.mcpClientsLoading && this.mcpClients.length === 0) {
      setTrustedHtml(container, trustedHtml('<div class="mcp-clients-loading">Loading...</div>', "legacy direct innerHTML migration"));
      return;
    }

    this.renderMcpClientsError();

    const active = this.mcpClients.filter(c => !c.revokedAt);
    const revoked = this.mcpClients.filter(c => c.revokedAt);

    if (active.length === 0 && revoked.length === 0) {
      const mcpUrl = 'https://api.worldmonitor.app/mcp';
      setTrustedHtml(container, trustedHtml(`
        <div class="mcp-clients-empty">
          <div class="mcp-clients-empty-title">No connected MCP clients yet</div>
          <div class="mcp-clients-empty-desc">To connect Claude Desktop or another AI client, paste this URL into the client's MCP server settings and sign in with your WorldMonitor Pro account:</div>
          <div class="mcp-clients-empty-url">
            <code>${escapeHtml(mcpUrl)}</code>
            <button class="btn btn-secondary mcp-clients-copy-url-btn" data-copy-value="${escapeHtml(mcpUrl)}">Copy URL</button>
          </div>
        </div>`, "legacy direct innerHTML migration"));
      return;
    }

    const formatDate = (ts: number) => new Date(ts).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    const formatRelative = (ts: number): string => {
      const ms = Date.now() - ts;
      const sec = Math.floor(ms / 1000);
      if (sec < 60) return 'just now';
      const min = Math.floor(sec / 60);
      if (min < 60) return `${min}m ago`;
      const hrs = Math.floor(min / 60);
      if (hrs < 24) return `${hrs}h ago`;
      return formatDate(ts);
    };

    const renderClient = (c: McpClientInfo) => {
      const isRevoked = !!c.revokedAt;
      const name = c.name?.trim() || 'Connected MCP client';
      const lastUsed = c.lastUsedAt ? formatRelative(c.lastUsedAt) : 'never';
      return `
        <div class="mcp-clients-item${isRevoked ? ' revoked' : ''}">
          <div class="mcp-clients-item-main">
            <span class="mcp-clients-item-name">${escapeHtml(name)}</span>
          </div>
          <div class="mcp-clients-item-meta">
            <span>Connected ${formatDate(c.createdAt)}</span>
            <span>Last used ${escapeHtml(lastUsed)}</span>
            ${isRevoked ? `<span class="mcp-clients-item-revoked-badge">Revoked ${formatDate(c.revokedAt!)}</span>` : ''}
          </div>
          ${!isRevoked ? `<button class="btn btn-ghost mcp-clients-revoke-btn" data-token-id="${escapeHtml(c.id)}">Revoke</button>` : ''}
        </div>
      `;
    };

    setTrustedHtml(container, trustedHtml(active.map(renderClient).join('')
      + (revoked.length > 0 ? `<div class="mcp-clients-revoked-section"><div class="mcp-clients-revoked-label">Revoked</div>${revoked.map(renderClient).join('')}</div>` : ''), "legacy direct innerHTML migration"));
  }
}
