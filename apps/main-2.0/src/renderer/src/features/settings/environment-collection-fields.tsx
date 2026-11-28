import { useState, type Dispatch, type SetStateAction, type ReactElement } from "react";
import { COLLECTION_MAX_BUFFER_MIB, COLLECTION_TIMEOUT_SECONDS, environmentCollectionLimits } from "../../../../core/environment-collection-limits";
import type { SessionEnvironment } from "../../../../core/types";
import { localize, type LanguageMode } from "../../language";

export interface CollectionLimitsDraft {
  timeout: string;
  buffer: string;
  editedTimeout?: boolean;
  editedBuffer?: boolean;
}

export function useCollectionLimitsDraft(environment: Pick<SessionEnvironment, "collectionTimeoutSeconds" | "collectionMaxBufferMiB"> = {}) {
  const [draft, setDraft] = useState<CollectionLimitsDraft>(() => {
    const limits = environmentCollectionLimits(environment);
    return { timeout: String(limits.collectionTimeoutSeconds), buffer: String(limits.collectionMaxBufferMiB) };
  });
  return {
    draft,
    setDraft,
    readLimits: () => environmentCollectionLimits({
      collectionTimeoutSeconds: draft.timeout.trim() ? Number(draft.timeout) : NaN,
      collectionMaxBufferMiB: draft.buffer.trim() ? Number(draft.buffer) : NaN,
    }),
  };
}

export function EnvironmentCollectionFields({ draft, setDraft, language, disabled = false }: {
  draft: CollectionLimitsDraft;
  setDraft: Dispatch<SetStateAction<CollectionLimitsDraft>>;
  language: LanguageMode;
  disabled?: boolean;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  return (
    <div className="collection-limits-fields">
      <label className="ssh-form-field">
        <span>{l("Collection timeout (seconds)", "采集总超时（秒）")}</span>
        <input type="number" min={COLLECTION_TIMEOUT_SECONDS.min} max={COLLECTION_TIMEOUT_SECONDS.max} step="1" required disabled={disabled}
          value={draft.timeout} onChange={(event) => setDraft({ ...draft, timeout: event.currentTarget.value, editedTimeout: true })} />
      </label>
      <label className="ssh-form-field">
        <span>{l("Output buffer (MiB)", "输出缓冲上限（MiB）")}</span>
        <input type="number" min={COLLECTION_MAX_BUFFER_MIB.min} max={COLLECTION_MAX_BUFFER_MIB.max} step="1" required disabled={disabled}
          value={draft.buffer} onChange={(event) => setDraft({ ...draft, buffer: event.currentTarget.value, editedBuffer: true })} />
      </label>
      <p className="settings-hint">{l(
        "Limits apply to each full collection, not SSH idle time. Defaults: 90 seconds / 128 MiB. For large environments, try 600 seconds / 256 MiB. A larger buffer allows more local memory use.",
        "限制适用于每轮完整采集，并非 SSH 空闲超时。默认 90 秒 / 128 MiB；大型环境可尝试 600 秒 / 256 MiB。提高缓冲上限会允许更多本机内存占用。",
      )}</p>
    </div>
  );
}
