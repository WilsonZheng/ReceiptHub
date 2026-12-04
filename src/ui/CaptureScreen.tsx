import { useEffect, useRef, useState } from 'react';
import { Camera, Crop as CropIcon, Sparkles, UploadCloud } from 'lucide-react';
import { processFile, type ProcessedFile } from '../lib/image';
import { clearDraft, emptyDraft, getDraft, isDraftDirty, setDraft } from '../lib/draft';
import { holdBusyWhilePicking } from '../lib/busy';
import { MAX_PDF_BYTES } from '../lib/image';
import { formatDate, localToday } from '../lib/dates';
import { filedGstPeriodOf, nextOpenGstPeriod, useTaxStateVersion } from '../lib/taxState';
import { formatNZD, gstFromTotalCents, parseNZD } from '../lib/money';
import {
  AI_PROXY_MAX_BODY_CHARS,
  AI_PROXY_URL,
  extractReceipt,
  ExtractError,
} from '../lib/extract';
import { buildHints, getOwnNames, learnOwnName } from '../lib/aiHints';
import {
  addCategoryToConfig,
  canonicalCategory,
  getConfig,
  getGeminiKey,
  getPat,
} from '../lib/settings';
import { AddChip } from './components/AddChip';
import { useLocale, useT } from '../lib/i18n';
import { categoryLabel } from '../lib/categories';
import { saveReceipt } from '../data/repo';
import { db } from '../data/db';
import { DateField } from './components/DateField';
import { ImageCropper } from './components/ImageCropper';
import { knownMerchantSpelling, lastCategoryFor } from '../lib/merchants';
import { findDuplicate } from '../lib/checks';
import { showToast } from '../lib/toast';
import { PhotoViewer } from './components/PhotoViewer';
import { fill } from './taxAgenda';
import type { Kind, Receipt, Space } from '../data/types';

export function CaptureScreen({ space, onSaved }: { space: Space; onSaved: () => void }) {
  const cameraRef = useRef<HTMLInputElement>(null);
  const libraryRef = useRef<HTMLInputElement>(null);
  // 从草稿恢复：切走再切回，所有内容（含照片）都还在
  const d0 = getDraft();
  const [files, setFiles] = useState<ProcessedFile[]>(d0.files);
  const [date, setDate] = useState(d0.date);
  const [merchant, setMerchant] = useState(d0.merchant);
  const [total, setTotal] = useState(d0.total);
  const [gstOverride, setGstOverride] = useState<number | null>(d0.gstOverride);
  const [kind, setKind] = useState<Kind>(d0.kind);
  const [category, setCategory] = useState(d0.category);
  const [items, setItems] = useState(d0.items);
  const [note, setNote] = useState(d0.note);
  // 最近的记录（按修改时间倒序）：商家名补全、统一拼写、按这家商家上次的分类自动选
  const [history, setHistory] = useState<Receipt[]>([]);
  // AI 读出的开票方和客户：手动切换收支时，商家名跟着换成另一方
  const parties = useRef<{ issuer?: string; billTo?: string }>({});
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState<ProcessedFile | null>(null);
  const [cropIndex, setCropIndex] = useState<number | null>(null);
  const [extracting, setExtracting] = useState(false);
  // 识别通常 5–10 秒，偶尔上游要等几十秒：过了 5 秒显示已等待的秒数，让人知道还在跑
  const [waitedS, setWaitedS] = useState(0);
  useEffect(() => {
    if (!extracting) return;
    const started = Date.now();
    setWaitedS(0);
    const timer = setInterval(() => setWaitedS(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [extracting]);
  const t = useT();
  const locale = useLocale();
  useTaxStateVersion(); // 税务页标了「已申报」后，下面的已报期提示要跟着变

  useEffect(() => {
    void db.receipts
      .orderBy('updatedAt')
      .reverse()
      .limit(300)
      .toArray()
      .then((rs) => setHistory(rs.filter((r) => !r.deleted)));
  }, []);
  const merchants = [...new Set(history.map((r) => r.merchant))];

  function chooseKind(k: Kind) {
    const { issuer, billTo } = parties.current;
    if (k === 'income' && billTo && merchant === issuer) setMerchant(billTo);
    if (k === 'expense' && issuer && merchant === billTo) setMerchant(issuer);
    setKind(k);
  }

  // 手动填的商家以前记过：沿用那次的分类（还没选分类时）
  function fillCategoryFromHistory() {
    if (category) return;
    const past = lastCategoryFor(merchant, space, kind, history);
    if (past && getConfig().categories[space][kind].includes(past)) setCategory(past);
  }

  // 空间或收支类型切换时，已选分类可能不在新列表里——重置（首渲染跳过，保护草稿恢复的分类）
  const firstRun = useRef(true);
  useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false;
      return;
    }
    setCategory('');
  }, [space, kind]);

  // 每次变更写回草稿
  useEffect(() => {
    setDraft({ files, date, merchant, total, kind, category, items, note, gstOverride });
  }, [files, date, merchant, total, kind, category, items, note, gstOverride]);

  function discard() {
    clearDraft();
    parties.current = {};
    const e = emptyDraft();
    setFiles(e.files);
    setDate(e.date);
    setMerchant('');
    setTotal('');
    setKind('expense');
    setCategory('');
    setItems('');
    setNote('');
    setGstOverride(null);
    setError('');
  }

  // 全屏预览：Esc 关闭（桌面键盘用户的退出路径）
  useEffect(() => {
    if (!preview) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPreview(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [preview]);

  // 桌面: 拖拽 + ⌘V 粘贴
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => void addFiles([...(e.clipboardData?.files ?? [])]);
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      void addFiles([...(e.dataTransfer?.files ?? [])]);
    };
    const onDrag = (e: DragEvent) => e.preventDefault();
    window.addEventListener('paste', onPaste);
    window.addEventListener('drop', onDrop);
    window.addEventListener('dragover', onDrag);
    return () => {
      window.removeEventListener('paste', onPaste);
      window.removeEventListener('drop', onDrop);
      window.removeEventListener('dragover', onDrag);
    };
  }, []);

  async function addFiles(list: File[], opts: { openCrop?: boolean } = {}) {
    if (!list.length) return;
    try {
      const processed = await Promise.all(list.map(processFile));
      const firstImage = processed.findIndex((f) => f.kind !== 'pdf');
      const startIndex = files.length;
      setFiles((cur) => [...cur, ...processed]);
      if (opts.openCrop && firstImage >= 0) setCropIndex(startIndex + firstImage);
      setError('');
    } catch {
      // 原始报错是英文（"PDF over 20MB"），按语言给用户能看懂的说法
      setError(
        list.some((f) => f.type === 'application/pdf' && f.size > MAX_PDF_BYTES)
          ? t('pdfTooBig')
          : t('attachErr'),
      );
    }
  }

  // 缩略图/预览的 object URL：文件变了才重建，旧的释放（以前每次按键都新建一批，内存一直涨）
  const [thumbUrls, setThumbUrls] = useState<string[]>([]);
  useEffect(() => {
    const created = files.map((f) =>
      f.kind === 'pdf' ? '' : URL.createObjectURL(f.thumb ?? f.full),
    );
    setThumbUrls(created);
    return () => created.forEach((u) => u && URL.revokeObjectURL(u));
  }, [files]);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!preview) return setPreviewUrl(null);
    const u = URL.createObjectURL(preview.full);
    setPreviewUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [preview]);
  function openPdf(blob: Blob) {
    const u = URL.createObjectURL(blob);
    window.open(u);
    setTimeout(() => URL.revokeObjectURL(u), 60_000);
  }
  // 打开相机/相册期间不自动套用新版本（iOS 弹出选择器时页面会变 hidden）
  const pickRelease = useRef<(() => void) | null>(null);
  function openPicker(ref: React.RefObject<HTMLInputElement | null>) {
    pickRelease.current?.();
    pickRelease.current = holdBusyWhilePicking();
    ref.current?.click();
  }
  useEffect(() => () => pickRelease.current?.(), []);

  const totalCents = parseNZD(total);
  const gstCents = gstOverride ?? (totalCents !== null ? gstFromTotalCents(totalCents) : 0);
  // 没有照片也能存：会计代记、暂时找不到票据的开支先记账，之后在详情页补（列表里标「缺票据」）
  const canSave = merchant.trim() && totalCents !== null && category && !saving;
  const amountInvalid = total.trim() !== '' && totalCents === null;
  const started = files.length > 0 || !!merchant.trim() || !!total.trim();
  // 存之前就提醒：同一天、同金额、同一家已经记过（同一张小票拍了两次最常见）
  const duplicate =
    totalCents !== null
      ? findDuplicate(history, { space, kind, date, totalCents, merchant })
      : undefined;

  async function handleSave() {
    if (!canSave || totalCents === null) return;
    setSaving(true);
    setError('');
    try {
      await saveReceipt({
        space,
        kind,
        date,
        merchant,
        totalCents,
        gstCents: space === 'company' ? gstCents : 0,
        category,
        note,
        items: items
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
        files,
      });
      // AI 读出的另一方就是你自己（支出的 Bill To、收入的开票方）：记下来，下次判断收支用
      learnOwnName({ kind, merchant }, parties.current);
      parties.current = {};
      // 只报金额：保存后马上跳到列表，商家名在那里看得到
      showToast(
        fill(t('savedToast'), { a: `${kind === 'income' ? '+' : '-'}${formatNZD(totalCents)}` }),
      );
      clearDraft();
      setFiles([]);
      setMerchant('');
      setTotal('');
      setNote('');
      setItems('');
      setCategory('');
      setGstOverride(null);
      setDate(localToday());
      onSaved();
    } catch {
      // 写库失败（配额/Blob 处理等）不再静默吞掉——明确告知可重试
      setError(t('saveErr'));
    } finally {
      setSaving(false);
    }
  }

  const cfg = getConfig();
  const categories = cfg.categories[space][kind];
  const catLabels = cfg.labels;
  // The unlock password (the data-repo token) is the device's sign-in for AI fill: no setup.
  const pat = getPat();
  const geminiKey = getGeminiKey();
  const aiReady = !!(pat || geminiKey);
  const cropFile = cropIndex !== null ? files[cropIndex] : null;

  // 用原图（非缩略图）送 AI：分辨率决定识别质量。
  async function handleExtract() {
    if (!aiReady || !files.length || extracting) return;
    setExtracting(true);
    setError('');
    try {
      // 全部照片一起送（同一票据的多页/多张），extract 内部上限 4 张
      const r = await extractReceipt(
        files.map((f) => ({ blob: f.full, kind: f.kind })),
        {
          gateway: pat
            ? { url: AI_PROXY_URL, token: pat, maxBodyChars: AI_PROXY_MAX_BODY_CHARS }
            : undefined,
          geminiKey: geminiKey ?? undefined,
          onFallback: () => showToast(t('aiUsedBackup')),
          categories: getConfig().categories[space],
          locale,
          // 收入发票只有知道哪家是你自己的公司、哪些是你的客户才判断得出来
          hints: buildHints(history, space, getOwnNames()),
        },
      );
      const k = r.kind ?? kind;
      if (r.kind) setKind(r.kind);
      // 以前记过的商家沿用当时的写法（"FASTBOLT LIMITED" 和 "Fastbolt Limited" 只留一种）
      const name = r.merchant && (knownMerchantSpelling(r.merchant, history) ?? r.merchant);
      if (name) setMerchant(name);
      parties.current = {
        issuer: r.issuer && (knownMerchantSpelling(r.issuer, history) ?? r.issuer),
        billTo: r.billTo && (knownMerchantSpelling(r.billTo, history) ?? r.billTo),
      };
      if (r.date) setDate(r.date);
      if (r.totalCents !== undefined) {
        setTotal((r.totalCents / 100).toFixed(2));
        // 票面写明不含 GST，或只有部分含 GST：按票面；否则按 3/23
        setGstOverride(r.gstCents ?? null);
      }
      if (r.items?.length) setItems(r.items.join('\n'));
      if (r.note) setNote(r.note);
      // 这家商家以前记过：用你上次选的分类，比 AI 猜的准
      const past = name ? lastCategoryFor(name, space, k, history) : undefined;
      // setKind 的 effect 会清空 category，这里用 setTimeout 排到其后
      if (past && getConfig().categories[space][k].includes(past)) {
        setTimeout(() => setCategory(past), 0);
      } else if (r.category) {
        setTimeout(() => setCategory(r.category!), 0);
      } else if (r.newCategory) {
        // AI 提名的新分类：自动加入该空间该收支类型并选中
        const next = addCategoryToConfig(space, k, r.newCategory);
        const canonical = canonicalCategory(next, space, k, r.newCategory);
        setTimeout(() => setCategory(canonical), 0);
      }
    } catch (e) {
      // 服务端的原话是唯一能区分"突发限流"和"额度没生效"的线索，直接显示出来。
      const detail = e instanceof ExtractError && e.detail ? ` (${e.detail})` : '';
      // 服务挂了、到上限了：没存 Gemini key 时顺便告诉用户可以加一个当自动备用
      const backupTip =
        !geminiKey &&
        e instanceof ExtractError &&
        (e.reason === 'rate_limit' || e.reason === 'unavailable')
          ? ` ${t('aiBackupTip')}`
          : '';
      if (e instanceof ExtractError && e.reason === 'auth') setError(t('aiErrAuth') + detail);
      else if (e instanceof ExtractError && e.reason === 'billing')
        setError(t('aiErrBilling') + detail);
      else if (e instanceof ExtractError && e.reason === 'rate_limit')
        // 网关背后是 ChatGPT 订阅，没有"控制台额度"可查：直接说稍后再试
        setError(t('aiErrRate') + detail + backupTip);
      else if (e instanceof ExtractError && e.reason === 'unavailable')
        setError(t('aiErrUnavailable') + detail + backupTip);
      else if (e instanceof ExtractError && e.reason === 'network')
        setError(t('aiErrNetwork') + detail);
      else if (e instanceof ExtractError && e.reason === 'request')
        setError(t('aiErrRequest') + detail);
      else if (e instanceof ExtractError && e.reason === 'empty') setError(t('aiErrEmpty'));
      else setError(t('aiErrOther'));
    } finally {
      setExtracting(false);
    }
  }

  return (
    <div className="screen-wrap grid gap-3 py-2 lg:grid-cols-[0.9fr_1.1fr] lg:items-start">
      <input
        ref={cameraRef}
        type="file"
        accept="image/*"
        capture="environment"
        hidden
        onChange={(e) => {
          pickRelease.current?.();
          void addFiles([...(e.target.files ?? [])], { openCrop: true });
          e.target.value = '';
        }}
      />
      <input
        ref={libraryRef}
        type="file"
        accept="image/*,application/pdf"
        multiple
        hidden
        onChange={(e) => {
          pickRelease.current?.();
          void addFiles([...(e.target.files ?? [])]);
          e.target.value = '';
        }}
      />

      <div className="flex flex-col gap-3">
        {files.length === 0 ? (
          <>
            <button
              onClick={() => openPicker(cameraRef)}
              className="panel flex min-h-36 flex-col items-center justify-center gap-3 border-dashed py-10 text-lg font-bold"
            >
              <Camera className="h-8 w-8" aria-hidden="true" />
              {t('takePhoto')}
            </button>
            <button onClick={() => openPicker(libraryRef)} className="btn-secondary w-full">
              <UploadCloud className="icon-lg" aria-hidden="true" />
              {t('uploadLabel')}
              <span className="hidden sm:inline">{t('uploadDesktopHint')}</span>
            </button>
            {/* iOS 的「浏览」即系统 Files：Google Drive/Dropbox 等都是其官方接入方 */}
            <p
              className="-mt-1 text-center text-xs sm:hidden"
              style={{ color: 'var(--color-ink-muted)' }}
            >
              {t('driveHint')}
            </p>
          </>
        ) : (
          // 已有照片：大按钮收成一行，把表单让到首屏（多页票据继续加页）
          <div className="grid grid-cols-2 gap-2">
            <button onClick={() => openPicker(cameraRef)} className="btn-secondary">
              <Camera className="icon" aria-hidden="true" />
              {t('takePhoto')}
            </button>
            <button onClick={() => openPicker(libraryRef)} className="btn-secondary">
              <UploadCloud className="icon" aria-hidden="true" />
              {t('uploadShort')}
            </button>
          </div>
        )}

        {files.length > 0 && (
          <div className="panel flex gap-2 overflow-x-auto p-2">
            {files.map((f, i) => (
              <div
                key={i}
                className="relative h-16 w-16 shrink-0 cursor-pointer overflow-hidden rounded-xl sm:h-20 sm:w-20"
                style={{ background: 'var(--color-surface-2)' }}
              >
                <button
                  type="button"
                  onClick={() => (f.kind === 'pdf' ? openPdf(f.full) : setPreview(f))}
                  className="h-full w-full"
                  aria-label={f.kind === 'pdf' ? t('openPdf') : t('previewPhoto')}
                >
                  {f.kind === 'pdf' ? (
                    <span className="flex h-full items-center justify-center text-xs font-bold">
                      PDF
                    </span>
                  ) : (
                    <img
                      src={thumbUrls[i] || undefined}
                      className="h-full w-full object-cover"
                      alt=""
                    />
                  )}
                </button>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    if (cropIndex === i) setCropIndex(null);
                    setFiles(files.filter((_, j) => j !== i));
                  }}
                  className="absolute right-1 top-1 flex h-7 w-7 items-center justify-center rounded-full text-xs font-bold"
                  style={{ background: 'rgba(0,0,0,.62)', color: 'var(--color-danger-ink)' }}
                  aria-label={t('removeFile')}
                >
                  ✕
                </button>
                {f.kind !== 'pdf' && (
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setCropIndex(i);
                    }}
                    className="absolute bottom-1 left-1 flex h-7 w-7 items-center justify-center rounded-full"
                    style={{ background: 'rgba(0,0,0,.62)', color: 'var(--color-danger-ink)' }}
                    aria-label={t('cropPhoto')}
                  >
                    <CropIcon className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 点缩略图全屏预览：点照片放大看小字，点旁边或 ✕ 关闭 */}
      {preview && previewUrl && <PhotoViewer url={previewUrl} onClose={() => setPreview(null)} />}
      {cropFile && cropFile.kind !== 'pdf' && (
        <ImageCropper
          file={cropFile}
          onCancel={() => setCropIndex(null)}
          onApply={(next) => {
            setFiles((cur) => cur.map((f, i) => (i === cropIndex ? next : f)));
            setCropIndex(null);
            setError('');
          }}
        />
      )}
      {/* 有照片就出现（本机已解锁即可用）：一键 AI 识别填表 */}
      <div className="flex flex-col gap-3">
        {files.length > 0 && aiReady && (
          <button
            onClick={() => void handleExtract()}
            disabled={extracting}
            className="btn-secondary w-full"
            style={{
              borderColor: 'var(--color-accent)',
              color: 'var(--color-accent)',
              background: 'transparent',
            }}
          >
            <Sparkles className="icon" aria-hidden="true" />
            {extracting
              ? waitedS >= 5
                ? fill(t('aiExtractingFor'), { s: String(waitedS) })
                : t('aiExtracting')
              : t('aiExtract')}
          </button>
        )}

        {error && (
          <p className="panel px-3 py-2 text-sm" style={{ color: 'var(--color-danger)' }}>
            {error}
          </p>
        )}

        <DateField value={date} onChange={setDate} />
        {space === 'company' && filedGstPeriodOf(date) && (
          <div className="panel grid gap-2 px-3 py-2 text-sm">
            <p style={{ color: 'var(--color-warning)' }}>{t('filedPeriodCapture')}</p>
            <button
              onClick={() => {
                const original = `${t('originalDate')} ${formatDate(date, locale)}`;
                setNote((n) => (n.trim() ? `${original} · ${n}` : original));
                setDate(nextOpenGstPeriod(date).from);
              }}
              className="btn-secondary min-h-9 justify-self-start px-3 py-1 text-xs"
            >
              {t('moveToOpenPeriod')} {formatDate(nextOpenGstPeriod(date).from, locale)}
            </button>
          </div>
        )}
        <input
          list="merchants"
          placeholder={t('merchant')}
          aria-label={t('merchant')}
          autoCapitalize="words"
          value={merchant}
          onChange={(e) => setMerchant(e.target.value)}
          onBlur={fillCategoryFromHistory}
          className="field"
        />
        <datalist id="merchants">
          {merchants.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
        <input
          inputMode="decimal"
          placeholder={t('totalInclGst')}
          aria-label={t('totalInclGst')}
          aria-invalid={amountInvalid}
          value={total}
          onChange={(e) => {
            setTotal(e.target.value);
            // 票面 GST 跟着旧金额走，金额改了就按 3/23 重算；选了「无 GST」的保持
            setGstOverride((g) => (g === 0 ? 0 : null));
          }}
          className="field amount"
          style={amountInvalid ? { borderColor: 'var(--color-danger)' } : undefined}
        />
        {amountInvalid && (
          <p className="-mt-1 text-xs" role="alert" style={{ color: 'var(--color-danger)' }}>
            {t('amountInvalid')}
          </p>
        )}

        {space === 'company' && totalCents !== null && (
          <div className="panel flex items-center justify-between px-3 py-2 text-sm muted">
            <span className="amount">
              GST {formatNZD(gstCents)}
              {gstOverride === null ? ' · × 3/23' : gstOverride > 0 && ` · ${t('gstAsPrinted')}`}
            </span>
            <button
              onClick={() => setGstOverride(gstOverride === 0 ? null : 0)}
              className="btn-secondary min-h-9 px-3 py-1 text-xs"
            >
              {gstOverride === 0 ? t('gstAuto') : t('noGst')}
            </button>
          </div>
        )}

        <div className="segmented-row">
          {(['expense', 'income'] as const).map((k) => (
            <button
              key={k}
              onClick={() => chooseKind(k)}
              aria-pressed={kind === k}
              className="segmented-btn flex-1"
              style={
                kind === k
                  ? { background: 'var(--color-accent)', color: 'var(--color-accent-ink)' }
                  : { background: 'var(--color-surface-2)', color: 'var(--color-ink-muted)' }
              }
            >
              {t(k)}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap gap-2">
          {categories.map((c) => (
            <button
              key={c}
              onClick={() => setCategory(c)}
              aria-pressed={category === c}
              className="chip-btn"
              style={
                category === c
                  ? { background: 'var(--color-accent)', color: 'var(--color-accent-ink)' }
                  : { background: 'var(--color-surface-2)', color: 'var(--color-ink-muted)' }
              }
            >
              {categoryLabel(c, locale, catLabels)}
            </button>
          ))}
          <AddChip
            onAdd={(name) => {
              const next = addCategoryToConfig(space, kind, name);
              setCategory(canonicalCategory(next, space, kind, name));
            }}
          />
        </div>

        <textarea
          placeholder={t('itemsPlaceholder')}
          aria-label={t('itemsPlaceholder')}
          value={items}
          onChange={(e) => setItems(e.target.value)}
          rows={Math.min(6, Math.max(2, items.split('\n').length))}
          className="field resize-none"
        />
        <textarea
          placeholder={t('noteOptional')}
          aria-label={t('noteOptional')}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={Math.min(4, Math.max(1, note.split('\n').length))}
          className="field resize-none"
        />
        {duplicate && (
          <p
            className="panel px-3 py-2 text-sm"
            role="status"
            style={{ color: 'var(--color-warning)' }}
          >
            {fill(t('dupWarning'), {
              m: duplicate.merchant,
              d: formatDate(duplicate.date, locale),
              a: formatNZD(duplicate.totalCents),
            })}
          </p>
        )}
        <button
          disabled={!canSave}
          onClick={() => void handleSave()}
          className="btn-primary btn-glow w-full disabled:opacity-40 disabled:shadow-none"
        >
          {saving ? t('saving') : t('save')}
        </button>
        {/* 禁用时点了没反应最劝退——明说差什么才能存（仅在已开始录入时提示） */}
        {!canSave && !saving && started && (
          <p className="-mt-1 text-center text-xs" style={{ color: 'var(--color-ink-muted)' }}>
            {t('saveHint')}
          </p>
        )}
        {canSave && files.length === 0 && kind === 'expense' && (
          <p className="-mt-1 text-center text-xs" style={{ color: 'var(--color-warning)' }}>
            {t('noFileNotice')}
          </p>
        )}
        {isDraftDirty({
          files,
          date,
          merchant,
          total,
          kind,
          category,
          items,
          note,
          gstOverride,
        }) && (
          <button onClick={discard} className="btn-secondary min-h-9 self-center px-3 py-1 text-xs">
            {t('discardDraft')}
          </button>
        )}
      </div>
    </div>
  );
}
