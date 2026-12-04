// The paste box on the Merge train page: PR links or repo#12 refs, one or many, in any layout; one press approves each PR's merge and
// puts it in its repo's merge train. It sends "merge" for those PRs through the one request call every surface uses
// (src/dash/api/v2/request.ts), so the server checks the sender's rights and each PR as for a typed command; a PR nobody started goes
// straight to the merge queue. Before the press it lists the PRs it read and what it could not; after, the reply says what ran.
import { useId, useState, type FormEvent, type KeyboardEvent } from "react";
import { t } from "../../../../../src/i18n/index.ts";
import { useApi } from "../../../api/client";
import { readPrs } from "../../../lib/pastedPrs";
import { resultLine, taken } from "../../../lib/useRequest";
import { canRun } from "../../../registry/permissions";
import { useUser } from "../../../shell/UserContext";
import { Button } from "../../../ui/atoms/Button";
import { Textarea } from "../../../ui/atoms/Textarea";

const short = (repo: string) => repo.slice(repo.lastIndexOf("/") + 1);

/** The box; nothing for a viewer who runs none of `repos`. */
export function AddPr({ repos, onAdded }: { repos: readonly string[]; onAdded: () => void }) {
  const user = useUser();
  const api = useApi();
  const mine = repos.filter((r) => canRun(user, r));
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [reply, setReply] = useState<{ ok: boolean; text: string } | null>(null);
  const id = useId();
  if (!mine.length) return null;
  const { prs, skipped } = readPrs(text, mine);

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!prs.length || busy) return;
    setBusy(true);
    try {
      const r = await api.v2.request({ items: prs, text: "merge" });
      const ok = taken(r.result);
      setReply({ ok, text: resultLine(r.result) });
      if (ok) { setText(""); onAdded(); }
    } catch (err) {
      setReply({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const onKey = (e: KeyboardEvent) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void send(); };
  const label = prs.length === 1 ? t("Approve and queue 1 PR") : t("Approve and queue {n} PRs", { n: prs.length });

  return (
    <form onSubmit={(e) => void send(e)} className="flex flex-col gap-2">
      <label htmlFor={id} className="text-xs font-medium text-ink/70">{t("Add PRs to the merge train")}</label>
      <Textarea id={id} rows={3} value={text} onChange={(e) => { setText(e.target.value); setReply(null); }} onKeyDown={onKey}
        placeholder={t("Paste PR links or repo#123, one or many")} className="w-full font-mono text-xs" />
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
        <div className="min-w-0 flex-1 text-xs">
          {prs.length > 0 && <p className="text-ink/70">{prs.map((p) => `${short(p.repo)}#${p.number}`).join(", ")}</p>}
          {skipped.length > 0 && <p className="text-warn">{t("Not read: {list}", { list: skipped.join(", ") })}</p>}
          {!text.trim() && <p className="text-ink/55">{t("Approves each merge and queues it; CI and a final check of the code still run before it lands.")}</p>}
        </div>
        <Button type="submit" variant="primary" loading={busy} disabled={!prs.length}>{prs.length ? label : t("Approve and queue")}</Button>
      </div>
      <div role="status" aria-live="polite" className={reply?.ok ? "whitespace-pre-line text-sm text-ink/80" : "whitespace-pre-line text-sm text-warn"}>{reply?.text ?? ""}</div>
    </form>
  );
}
