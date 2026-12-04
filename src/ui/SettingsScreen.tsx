import { Fragment, useEffect, useState } from 'react';
import { liveQuery } from 'dexie';
import { Eye, EyeOff, ExternalLink, Languages, RefreshCw, X } from 'lucide-react';
import { db } from '../data/db';
import {
  addCategoryToConfig,
  clearPat,
  getAiKey,
  getAiProvider,
  getConfig,
  setAiKey,
  setAiProvider,
  setCategoryLabel,
  setConfig,
  DATA_REPO,
  type AiProvider,
} from '../lib/settings';
import { AddChip } from './components/AddChip';
import { setLocale, useLocale, useT, type Locale } from '../lib/i18n';
import { categoryLabel, isKnownCategory } from '../lib/categories';
import { setTheme, useTheme, type Theme } from '../lib/theme';
import { syncNow, useSyncStatus } from '../sync/useSync';
import { versionLabel } from '../lib/appVersion';
import { showToast } from '../lib/toast';
import type { CheckResult } from './useAppUpdate';
import type { AppConfig, Kind, Space } from '../data/types';

function Pill({ active, label, onClick }: { active: boolean; label: string; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      className="segmented-btn"
      style={
        active
          ? { background: 'var(--color-accent)', color: 'var(--color-accent-ink)' }
          : { background: 'var(--color-surface-2)', color: 'var(--color-ink-muted)' }
      }
    >
      {label}
    </button>
  );
}

interface UpdateControls {
  needRefresh: boolean;
  apply: () => void;
  check: () => Promise<CheckResult>;
}

export function SettingsScreen({
  onPatCleared,
  update,
}: {
  onPatCleared: () => void;
  update: UpdateControls;
}) {
  const [checkState, setCheckState] = useState<CheckResult | 'idle' | 'checking'>('idle');
  const { status, pending } = useSyncStatus();
  const [counts, setCounts] = useState({ receipts: 0, photos: 0 });
  const [config, setLocalConfig] = useState(getConfig());
  const [aiProvider, setAiProviderLocal] = useState<AiProvider>(getAiProvider);
  const [aiKey, setAiKeyLocal] = useState(() => getAiKey(getAiProvider()) ?? '');
  const [aiSaved, setAiSaved] = useState(false);
  const [showAiKey, setShowAiKey] = useState(false);
  // 自定义分类的双语译名就地编辑：一次编辑一个，editingLabel 存 canonical key
  const [editingLabel, setEditingLabel] = useState<string | null>(null);
  const [labelDraft, setLabelDraft] = useState('');
  const [confirmingLock, setConfirmingLock] = useState(false);
  const locale = useLocale();
  const theme = useTheme();
  const t = useT();

  useEffect(() => {
    // 软删除的墓碑记录不计入统计；liveQuery 让删除后立刻刷新
    const sub = liveQuery(async () => {
      const alive = await db.receipts.filter((r) => !r.deleted).toArray();
      const ids = new Set(alive.map((r) => r.id));
      const photos = await db.photos.filter((p) => ids.has(p.receiptId)).count();
      return { receipts: alive.length, photos };
    }).subscribe({ next: setCounts });
    return () => sub.unsubscribe();
  }, []);

  function addCategory(space: Space, kind: Kind, name: string) {
    setLocalConfig(addCategoryToConfig(space, kind, name));
  }
  // 打开/提交"当前语言下的显示名"编辑：改的是显示层，canonical key 不动
  function openLabelEditor(cat: string) {
    setEditingLabel(cat);
    setLabelDraft(config.labels?.[cat]?.[locale] ?? '');
  }
  function commitLabel() {
    if (editingLabel) setLocalConfig(setCategoryLabel(editingLabel, locale, labelDraft));
    setEditingLabel(null);
    setLabelDraft('');
  }
  function removeCategory(space: Space, kind: Kind, cat: string) {
    // 带上 labels：以前只写 categories，删任何一个分类都会把所有自定义译名一起清掉
    const next: AppConfig = {
      ...config,
      categories: {
        ...config.categories,
        [space]: {
          ...config.categories[space],
          [kind]: config.categories[space][kind].filter((c) => c !== cat),
        },
      },
    };
    setConfig(next);
    setLocalConfig(next);
  }

  const LOCALES: { value: Locale; label: string }[] = [
    { value: 'en', label: 'English' },
    { value: 'zh', label: '中文' },
  ];
  const THEMES: { value: Theme; labelKey: 'dark' | 'light' }[] = [
    { value: 'dark', labelKey: 'dark' },
    { value: 'light', labelKey: 'light' },
  ];
  const AI_PROVIDER_PILLS: { value: AiProvider; label: string }[] = [
    { value: 'gateway', label: t('aiGatewayName') },
    { value: 'mistral', label: 'Mistral' },
    { value: 'gemini', label: 'Gemini' },
  ];
  const AI_HINT = {
    gateway: 'aiHintGateway',
    mistral: 'aiHintMistral',
    gemini: 'aiHintGemini',
  } as const;
  const AI_PLACEHOLDER = {
    gateway: 'aiKeyPlaceholderGateway',
    mistral: 'aiKeyPlaceholderMistral',
    gemini: 'aiKeyPlaceholderGemini',
  } as const;
  // 网关的 app token 由 Wilson 在服务器上发，没有公开控制台可链
  const AI_CONSOLE: Partial<Record<AiProvider, string>> = {
    mistral: 'https://console.mistral.ai/api-keys',
    gemini: 'https://aistudio.google.com/apikey',
  };

  function chooseAiProvider(provider: AiProvider) {
    setAiProvider(provider);
    setAiProviderLocal(provider);
    setAiKeyLocal(getAiKey(provider) ?? '');
    setAiSaved(false);
    setShowAiKey(false);
  }

  async function checkForUpdate() {
    setCheckState('checking');
    setCheckState(await update.check());
  }
  const checkMsg: Partial<
    Record<CheckResult, 'upToDate' | 'updateCheckFailed' | 'updateUnsupported'>
  > = { latest: 'upToDate', error: 'updateCheckFailed', unsupported: 'updateUnsupported' };
  const checkMsgKey = checkState in checkMsg ? checkMsg[checkState as CheckResult] : undefined;

  return (
    <div className="screen-wrap grid gap-4 py-2 text-sm lg:grid-cols-2 lg:items-start">
      <section className="panel panel-pad">
        <h3 className="font-bold">{t('preferences')}</h3>
        <div className="mt-2 flex items-center justify-between">
          <span style={{ color: 'var(--color-ink-muted)' }}>{t('language')}</span>
          <div className="flex gap-1.5">
            {LOCALES.map((l) => (
              <Pill
                key={l.value}
                active={locale === l.value}
                label={l.label}
                onClick={() => setLocale(l.value)}
              />
            ))}
          </div>
        </div>
        <div className="mt-2 flex items-center justify-between">
          <span style={{ color: 'var(--color-ink-muted)' }}>{t('theme')}</span>
          <div className="flex gap-1.5">
            {THEMES.map((th) => (
              <Pill
                key={th.value}
                active={theme === th.value}
                label={t(th.labelKey)}
                onClick={() => setTheme(th.value)}
              />
            ))}
          </div>
        </div>
      </section>

      {/* 关于：当前版本 + 手动检查更新 */}
      <section className="panel panel-pad">
        <h3 className="font-bold">{t('about')}</h3>
        <div className="mt-2 flex items-center justify-between gap-3">
          <span style={{ color: 'var(--color-ink-muted)' }}>{t('version')}</span>
          <span className="amount text-sm">{versionLabel()}</span>
        </div>
        {update.needRefresh ? (
          <button onClick={update.apply} className="btn-primary mt-3 w-full text-sm">
            <RefreshCw className="icon" aria-hidden="true" />
            {t('updateAvailable')} · {t('updateNow')}
          </button>
        ) : (
          <button
            onClick={() => void checkForUpdate()}
            disabled={checkState === 'checking'}
            className="btn-secondary mt-3 w-full disabled:opacity-60"
          >
            <RefreshCw
              className={`icon ${checkState === 'checking' ? 'ptr-spin' : ''}`}
              aria-hidden="true"
            />
            {checkState === 'checking' ? t('checkingUpdate') : t('checkUpdate')}
          </button>
        )}
        {checkMsgKey && !update.needRefresh && (
          <p
            className="mt-2 text-center text-xs"
            role="status"
            style={{
              color: checkState === 'latest' ? 'var(--color-accent)' : 'var(--color-ink-muted)',
            }}
          >
            {t(checkMsgKey)}
          </p>
        )}
        <p className="mt-2 text-xs" style={{ color: 'var(--color-ink-muted)' }}>
          {t('autoUpdateHint')}
        </p>
      </section>

      <section className="panel panel-pad">
        <h3 className="font-bold">{t('aiTitle')}</h3>
        <div className="mt-2 flex gap-1.5" role="group" aria-label={t('aiProvider')}>
          {AI_PROVIDER_PILLS.map((provider) => (
            <Pill
              key={provider.value}
              active={aiProvider === provider.value}
              label={provider.label}
              onClick={() => chooseAiProvider(provider.value)}
            />
          ))}
        </div>
        <p className="mt-1 text-xs" style={{ color: 'var(--color-ink-muted)' }}>
          {t(AI_HINT[aiProvider])}
          {AI_CONSOLE[aiProvider] && (
            <>
              {' '}
              <a
                href={AI_CONSOLE[aiProvider]}
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                {t('aiGetKey')} <ExternalLink className="inline h-3 w-3" aria-hidden="true" />
              </a>
            </>
          )}
        </p>
        <div className="mt-2 grid grid-cols-[1fr_auto_auto] gap-2">
          <input
            type={showAiKey ? 'text' : 'password'}
            value={aiKey}
            onChange={(e) => setAiKeyLocal(e.target.value)}
            placeholder={t(AI_PLACEHOLDER[aiProvider])}
            className="field"
          />
          <button
            onClick={() => setShowAiKey(!showAiKey)}
            aria-label={t('toggleKeyVisibility')}
            className="btn-secondary px-3"
          >
            {showAiKey ? (
              <EyeOff className="icon" aria-hidden="true" />
            ) : (
              <Eye className="icon" aria-hidden="true" />
            )}
          </button>
          <button
            onClick={() => {
              setAiProvider(aiProvider);
              setAiKey(aiProvider, aiKey);
              setAiSaved(true);
              if (aiKey.trim()) showToast(t('keySavedToast'));
              setTimeout(() => setAiSaved(false), 1500);
            }}
            className="btn-secondary whitespace-nowrap"
          >
            {aiSaved ? '✓' : t('saveKey')}
          </button>
        </div>
        {aiKey && (
          <button
            onClick={() => {
              setAiKey(aiProvider, '');
              setAiKeyLocal('');
              setShowAiKey(false);
            }}
            className="mt-2 rounded-lg px-3 py-1.5 text-xs"
            style={{ color: 'var(--color-danger)', background: 'var(--color-surface-2)' }}
          >
            {t('remove')}
          </button>
        )}
      </section>

      <section className="panel panel-pad">
        <h3 className="font-bold">{t('sync')}</h3>
        <p style={{ color: 'var(--color-ink-muted)' }}>
          {t(`status_${status}`)} · {pending} {t('pendingUnit')} · {counts.receipts}{' '}
          {t(counts.receipts === 1 ? 'receiptUnit' : 'receiptsUnit')} · {counts.photos}{' '}
          {t(counts.photos === 1 ? 'photoUnit' : 'photosUnit')}
        </p>
        <div className="mt-2 flex gap-2">
          <button onClick={() => void syncNow()} className="btn-secondary">
            <RefreshCw className="icon" aria-hidden="true" />
            {t('syncNow')}
          </button>
          <a
            className="btn-secondary"
            href={`https://github.com/${DATA_REPO}`}
            target="_blank"
            rel="noreferrer"
          >
            {t('dataRepo')} <ExternalLink className="icon" aria-hidden="true" />
          </a>
        </div>
      </section>

      {/* 分类管理：公司 / 个人 各自独立卡片，组尾 ＋ 就地添加 */}
      {(['company', 'personal'] as const).map((sp) => (
        <section key={sp} className="panel panel-pad">
          <h3 className="font-bold">
            {t('categories')} · {t(sp)}
          </h3>
          {(['expense', 'income'] as const).map((k) => (
            <div key={k} className="mt-2.5">
              <p
                className="text-[10px] font-semibold tracking-wide"
                style={{ color: 'var(--color-ink-muted)' }}
              >
                {t(k)}
              </p>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                {config.categories[sp][k].map((c) => (
                  <Fragment key={c}>
                    <span
                      className="chip-btn inline-flex items-center gap-1"
                      style={{ background: 'var(--color-surface-2)' }}
                    >
                      {categoryLabel(c, locale, config.labels)}{' '}
                      {/* 内置分类天然双语；自定义分类才需用户补当前语言的显示名 */}
                      {!isKnownCategory(c) && (
                        <button
                          onClick={() => (editingLabel === c ? commitLabel() : openLabelEditor(c))}
                          aria-label={t('setDisplayName')}
                          className="flex h-6 w-6 items-center justify-center rounded-full"
                          style={editingLabel === c ? { color: 'var(--color-accent)' } : undefined}
                        >
                          <Languages className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      )}
                      <button
                        onClick={() => removeCategory(sp, k, c)}
                        aria-label={`${t('remove')} ${categoryLabel(c, locale, config.labels)}`}
                        className="-mr-1 flex h-6 w-6 items-center justify-center rounded-full"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </span>
                    {editingLabel === c && (
                      <input
                        autoFocus
                        value={labelDraft}
                        onChange={(e) => setLabelDraft(e.target.value)}
                        onBlur={commitLabel}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') commitLabel();
                          if (e.key === 'Escape') {
                            setEditingLabel(null);
                            setLabelDraft('');
                          }
                        }}
                        placeholder={t('displayNameIn')}
                        aria-label={t('setDisplayName')}
                        className="min-h-10 w-40 rounded-full px-3 text-base"
                        style={{
                          background: 'var(--color-surface-2)',
                          border: '1px solid var(--color-accent)',
                          outline: 'none',
                          color: 'var(--color-ink)',
                        }}
                      />
                    )}
                  </Fragment>
                ))}
                <AddChip onAdd={(name) => addCategory(sp, k, name)} />
              </div>
            </div>
          ))}
        </section>
      ))}

      <section className="panel panel-pad">
        <h3 className="font-bold">{t('access')}</h3>
        {!confirmingLock ? (
          <button
            onClick={() => setConfirmingLock(true)}
            className="btn-secondary mt-2"
            style={{ color: 'var(--color-danger)', background: 'var(--color-surface-2)' }}
          >
            {t('clearPat')}
          </button>
        ) : (
          // 就地确认：以前点一下就直接退出，手滑一次就得重新找密码
          <div className="mt-2 flex flex-col gap-2">
            <p className="font-semibold">{t('lockConfirm')}</p>
            <p className="text-xs muted">{t('lockKeepsData')}</p>
            {pending > 0 && (
              <p className="text-xs" style={{ color: 'var(--color-warning)' }}>
                {t('lockPendingWarn').replace('{n}', String(pending))}
              </p>
            )}
            <div className="flex gap-2">
              <button onClick={() => setConfirmingLock(false)} className="btn-secondary flex-1">
                {t('cancel')}
              </button>
              <button
                onClick={() => {
                  clearPat();
                  onPatCleared();
                }}
                className="btn-secondary flex-1"
                style={{ background: 'var(--color-danger)', color: 'var(--color-danger-ink)' }}
              >
                {t('confirmLock')}
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
