import { useAiProvider } from './ChatgptProviderPanel';
import { useMemo, useState } from "react";
import type {
  CourseImportResult,
  SelectedImage,
  Source,
  SourceImport,
} from "../../shared/contracts";
import { displayInstant, operationId } from "../calendar-layout";
import type { PlannerUI } from "../hooks/usePlanner";
import { readBrowserImage } from '../mobile/browser-image';
import { useMobile } from '../mobile/layout';
import { isClearedPhoneSource, isExtractedQQSource } from '../source-presentation';
import { LocalSourceViewer } from './LocalSourceViewer';
import { QQSearchActions } from './QQSearchActions';
import { clearedCaptureSource } from '../../shared/capture-evidence';
export function ImportDialog({
  ui,
  onClose,
  settings,
}: {
  ui: PlannerUI;
  onClose: () => void;
  settings: () => void;
}) {
  const mobile = useMobile();
  const chatgpt = useAiProvider(ui.snapshot?.keyStatus.scope === 'cloud' ? null : ui.host).snapshot?.config.provider === 'chatgpt';
  const [kind, setKind] = useState<"text" | "image">("text"),
    [text, setText] = useState(""),
    [label, setLabel] = useState(""),
    [sentAt, setSentAt] = useState(""),
    [image, setImage] = useState<SelectedImage | null>(null),
    [saved, setSaved] = useState<{ draft: SourceImport; id: string } | null>(null);
  const [imageError, setImageError] = useState('');
  const [readingImage, setReadingImage] = useState(false);
  const cloud = !ui.host || ui.snapshot?.keyStatus.scope === 'cloud';
  const draft = useMemo(() => ({
    ...(kind === 'text' ? { kind, text } : { kind, imageDataUrl: image?.imageDataUrl ?? null }),
    label,
    sentAt: sentAt ? `${sentAt}:00+08:00` : null,
  }), [kind, text, image, label, sentAt]);
  const savedId = saved?.draft === draft ? saved.id : null;
  async function selectBrowserImage(file?: File) {
    if (!file) return;
    setReadingImage(true); setImageError(''); setImage(null);
    try { const selected = await readBrowserImage(file); setImage(selected); if (!label) setLabel(selected.label); }
    catch (error) { setImageError(error instanceof Error ? error.message : '截图读取失败。'); }
    finally { setReadingImage(false); }
  }
  async function save(analyze: boolean) {
    if (!ui.client) return;
    let sourceId = savedId;
    if (!sourceId) {
      const source = await ui.run(() =>
        ui.client!.importSource({ operationId: operationId(), source: draft }),
      );
      if (!source) return;
      sourceId = source.id;
      setSaved({ draft, id: sourceId });
    }
    ui.setNotice(cloud ? "来源已保存在云端资料服务" : "来源已保存在本机");
    if (analyze) {
      const result = await ui.run(
        () =>
          ui.client!.analyzeSource({
            operationId: operationId(),
            sourceId,
          }),
        (r) => r.status === 'failed' ? ui.setError(r.message) : ui.setNotice(r.message),
      );
      if (result) onClose();
    } else onClose();
  }
  return (
    <div className="editor-form">
      <p className="hint">{cloud
        ? '原文先保存在云端。你点提交后才发给 DeepSeek 分析，分析完成后会清理云端原文。'
        : chatgpt ? '原文先保存在本机。你点提交后才发给 ChatGPT 分析。' : '原文先保存在本机。你点提交后才发给 DeepSeek 分析。'}
        {cloud && ui.host && '桌面端也会尝试保留本机副本。'}
        缺少发送时间时，相对日期会留待确认。
      </p>
      <div className="tabs">
        <button
          className={kind === "text" ? "selected" : ""}
          onClick={() => setKind("text")}
        >
          粘贴文字
        </button>
        <button
          className={kind === "image" ? "selected" : ""}
          onClick={() => setKind("image")}
        >
          消息截图
        </button>
      </div>
      <label>
        群 / 来源标签
        <input
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="例如：课程通知群"
        />
      </label>
      <label>
        实际发送时间（可留空）
        <input
          type="datetime-local"
          value={sentAt}
          onChange={(e) => setSentAt(e.target.value)}
        />
      </label>
      {kind === "text" ? (
        <label>
          原始消息
          <textarea
            rows={10}
            maxLength={100000}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="保留原文，便于核对行动、收益和时间。"
          />
        </label>
      ) : (
        <div>
          {ui.host && !mobile ? <button
            onClick={() =>
              void ui.run(
                () => ui.host!.selectImage(),
                (selected) => {
                  if (selected) {
                    setImage(selected);
                    if (!label) setLabel(selected.label);
                  }
                },
              )
            }
          >
            选择 PNG / JPEG 截图
          </button> : <label>选择 PNG / JPEG 截图（不超过 10 MB）<input type="file" accept="image/png,image/jpeg" disabled={readingImage} onChange={event => { void selectBrowserImage(event.currentTarget.files?.[0]); event.currentTarget.value = ''; }} /></label>}
          {readingImage && <p role="status">正在读取截图…</p>}
          {imageError && <p role="alert" className="error">{imageError}</p>}
          {image && (
            <img
              className="source-image"
              src={image.imageDataUrl}
              alt="所选消息截图"
            />
          )}
        </div>
      )}
      {savedId && <p className="success">原文已保存，可在导入记录重试。</p>}
      {!chatgpt && !ui.snapshot?.keyStatus.configured && (
        <div className="warning">
          DeepSeek 尚未配置。你可以先保存原文。
          <button onClick={settings}>{ui.host ? '前往设置密钥' : '去填写 Key'}</button>
        </div>
      )}
      {ui.error && (
        <p role="alert" className="error">
          {ui.error}
        </p>
      )}
      <footer className="form-footer">
        <button onClick={onClose}>取消</button>
        <button
          disabled={
            ui.busy || readingImage ||
            (!text.trim() && kind === "text") ||
            (!image && kind === "image")
          }
          onClick={() => void save(false)}
        >
          仅保存原文
        </button>
        <button
          className="primary"
          disabled={
            ui.busy || readingImage ||
            (!text.trim() && kind === "text") ||
            (!image && kind === "image")
          }
          onClick={() => void save(true)}
        >
          保存并提交 AI 分析
        </button>
      </footer>
    </div>
  );
}
export function SourceViewer({
  source: storedSource,
  ui,
  onClose,
  courses,
  settings,
  onCapture,
}: {
  source: Source;
  ui: PlannerUI;
  onClose: () => void;
  courses: (r: CourseImportResult) => void;
  settings: () => void;
  onCapture?: (reference: NonNullable<Source['captureRef']>) => void;
}) {
  const mobile = useMobile();
  const chatgpt = useAiProvider(ui.snapshot?.keyStatus.scope === 'cloud' ? null : ui.host).snapshot?.config.provider === 'chatgpt';
  const [ack, setAck] = useState(false);
  const source = storedSource.captureRef?.cleared ? clearedCaptureSource(storedSource) : storedSource;
  async function retry() {
    if (!ui.client || source.captureRef || isExtractedQQSource(source) || isClearedPhoneSource(source)) return;
    if (source.purpose === "courses") {
      if (!ui.host) return;
      const r = await ui.run(() =>
        ui.host!.importCourses({
          kind: "source",
          operationId: operationId(),
          sourceId: source.id,
        }),
      );
      if (r) courses(r);
    } else
      await ui.run(
        () =>
          ui.client!.analyzeSource({
            operationId: operationId(),
            sourceId: source.id,
          }),
        (r) => r.status === 'failed' ? ui.setError(r.message) : ui.setNotice(r.message),
      );
  }
  if (ui.host && !mobile && ui.snapshot?.keyStatus.scope === 'cloud' && (isExtractedQQSource(source) || isClearedPhoneSource(source))) return <LocalSourceViewer sourceId={source.id} host={ui.host} onClose={onClose} onCapture={onCapture} />;
  if (source.captureRef?.cleared && (!ui.host || mobile)) return <div className="editor-form"><p>{source.text}</p><button onClick={onClose}>关闭来源详情</button></div>;
  if (isExtractedQQSource(source) || ((!ui.host || mobile) && source.captureRef)) return <div className="editor-form">
    <p>{source.captureRef?.accountId.startsWith('wechat:') || source.label?.startsWith('微信') ? '微信' : 'QQ'} 来源 · {source.label || '无标签'}</p>
    <p className="warning">{source.captureRef?.accountId.startsWith('wechat:') || source.label?.startsWith('微信') ? '微信' : 'QQ'} 原文和附件仅保存在采集电脑，目前无法在手机查看。手机仅接收提炼结果。</p>
    <p className="hint">请在采集电脑上核对原始消息或附件；手机不能读取电脑本地文件。</p>
    <button onClick={onClose}>关闭来源详情</button>
  </div>;
  if (isClearedPhoneSource(source)) return <div className="editor-form">
    <p>手机导入 · 分析输入已清理</p>
    <p className="warning">原始文本或截图已清理，提炼出的事项与独立任务仍保留。</p>
    <p className="hint">这份输入已不能再次分析；如需补充信息，请重新导入新的内容。</p>
    <button onClick={onClose}>关闭来源详情</button>
  </div>;
  return (
    <div className="editor-form">
      <p>
        {source.captureRef ? (source.captureRef.accountId.startsWith('wechat:') ? '微信采集依据' : 'QQ 采集依据') : source.purpose === "courses" ? "课表截图原件" : "消息原件"} ·{" "}
        {source.label || "无标签"}
      </p>
      <dl className="source-metadata">
        <dt>发送时间</dt>
        <dd>
          {displayInstant(source.sentAt)}
          {!source.sentAt && " · 不能用导入时间替代"}
        </dd>
        <dt>导入时间</dt>
        <dd>{displayInstant(source.importedAt)}</dd>
        <dt>处理状态</dt>
        <dd>
          {
            {
              saved: "已保存，待提交",
              processing: "处理中",
              failed: "失败，可重试",
              succeeded: "完成",
              "needs-review": "需要校对",
            }[source.status]
          }
        </dd>
      </dl>
      {source.captureRef && !source.captureRef.cleared && <section className="capture-source-reference">
        <dl className="source-metadata"><dt>来源群</dt><dd>{source.captureRef.groupId}</dd><dt>依据位置</dt><dd>{source.captureRef.locator}</dd><dt>资料类型</dt><dd>{source.captureRef.transcribed ? 'AI 图片转写 · 请对照原件核对' : source.captureRef.attachmentId ? '附件提取正文' : '群消息文字'}</dd></dl>
        <p className="hint">以下是形成这条候选时保留的依据。原始群消息或附件可能随后更正、撤回或被清理，请在采集记录中核对。</p>
        {onCapture && <button onClick={() => onCapture(source.captureRef!)}>查看本机采集记录与附件</button>}
        <QQSearchActions evidence={{ platform: source.captureRef.accountId.startsWith('wechat:') ? 'wechat' : 'qq', groupId: source.captureRef.groupId, sentAt: source.sentAt, text: source.text, attachment: Boolean(source.captureRef.attachmentId || source.captureRef.transcribed) }} />
        <p className="fine-print">需要重新分析时，请到 QQ 采集的分析批次中操作，以保留完整上下文和已完成进度。</p>
      </section>}
      {source.imageDataUrl && (
        <img
          className="source-image"
          src={source.imageDataUrl}
          alt="保留的原始截图"
        />
      )}
      {source.text && <pre className="original-text">{source.text}</pre>}
      {source.error && <p className="error">{source.error}</p>}
      {!chatgpt && !ui.snapshot?.keyStatus.configured && ui.host && (
        <button onClick={settings}>配置 DeepSeek 密钥</button>
      )}
      {!source.captureRef && <button
        className="primary"
        disabled={ui.busy || source.status === "processing"}
        onClick={() => void retry()}
      >
        {source.purpose === "courses"
          ? "重新识别并校对课表"
          : "提交 / 重试消息分析"}
      </button>}
      <fieldset className="warning">
        <legend>{source.captureRef ? '删除这份候选依据' : '删除原始资料'}</legend>
        <p>{source.captureRef?.cleared ? '这会删除已清理的来源记录。关联摘要与独立任务会保留。' : source.captureRef ? `这会删除此处保留的候选依据。清理群原文与附件，请到${source.captureRef.accountId.startsWith('wechat:') ? '微信' : ' QQ '}采集页操作。` : '这会失去原文核对依据。关联摘要与独立任务会保留。'}</p>
        <label className="check">
          <input
            type="checkbox"
            checked={ack}
            onChange={(e) => setAck(e.target.checked)}
          />
          我理解来源核对资料将被删除
        </label>
        <button
          className="danger"
          disabled={!ack || ui.busy}
          onClick={() =>
            void ui
              .mutate([
                {
                  type: "delete",
                  entity: "source",
                  id: source.id,
                  expectedVersion: source.version,
                  acknowledgeProvenanceLoss: true,
                },
              ])
              .then((r) => {
                if (r && r.status !== "clarification") onClose();
              })
          }
        >
          删除原文
        </button>
      </fieldset>
      {ui.error && (
        <p className="error" role="alert">
          {ui.error}
        </p>
      )}
    </div>
  );
}
