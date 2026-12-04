// "Add PR" on the Merge train page: approves a pull request's merge and puts it in its repo's merge train. It sends "merge" for the PR
// through the one request call every surface uses (src/dash/api/v2/request.ts), so the server checks the sender's rights and the PR
// as for a typed command; a PR nobody started goes straight to the merge queue. The reply line says what ran, or why nothing did.
import { useId, useRef, useState, type FormEvent } from "react";
import { PlusIcon } from "@phosphor-icons/react";
import { t } from "../../../../../src/i18n/index.ts";
import { useApi } from "../../../api/client";
import { resultLine, taken } from "../../../lib/useRequest";
import { canRun } from "../../../registry/permissions";
import { useUser } from "../../../shell/UserContext";
import { Button } from "../../../ui/atoms/Button";
import { Input } from "../../../ui/atoms/Input";
import { Select } from "../../../ui/atoms/Select";
import { Dialog } from "../../../ui/molecules/Dialog";

const short = (repo: string) => repo.slice(repo.lastIndexOf("/") + 1);

/**
 * The PR the text names, of one of `repos`: a GitHub pull request URL, `repo#12`, or `#12` / `12` in `fallback`. A string says what
 * is wrong.
 */
export function parsePr(text: string, repos: readonly string[], fallback: string): { repo: string; number: number } | string {
  const s = text.trim();
  const url = /github\.com\/[^/\s]+\/([^/\s]+)\/pull\/(\d+)/i.exec(s);
  const ref = url ? [url[1]!, url[2]!] : /^([\w.-]+)?#?(\d+)$/.exec(s.replace(/\s+/g, ""))?.slice(1);
  if (!ref) return t("Give a pull request as a link, repo#12 or #12");
  const [name, n] = ref;
  const repo = name ? repos.find((r) => short(r).toLowerCase() === name.toLowerCase()) : fallback;
  if (!repo) return name ? t("You cannot merge in {repo}", { repo: name }) : t("Pick a repo");
  return { repo, number: Number(n) };
}

/** The button and its dialog; nothing for a viewer who runs none of `repos`. */
export function AddPr({ repos, preferred, onAdded }: { repos: readonly string[]; preferred: string; onAdded: () => void }) {
  const user = useUser();
  const api = useApi();
  const mine = repos.filter((r) => canRun(user, r));
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [repo, setRepo] = useState("");
  const [busy, setBusy] = useState(false);
  const [reply, setReply] = useState<{ ok: boolean; text: string } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const inputId = useId();
  if (!mine.length) return null;
  const pick = repo || (mine.includes(preferred) ? preferred : mine[0]!);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const pr = parsePr(text, mine, pick);
    if (typeof pr === "string") {
      setReply({ ok: false, text: pr });
      return;
    }
    setBusy(true);
    try {
      const r = await api.v2.request({ items: [pr], text: "merge" });
      const ok = taken(r.result);
      setReply({ ok, text: resultLine(r.result) });
      if (ok) {
        setText("");
        onAdded();
      }
    } catch (err) {
      setReply({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button ref={button} icon={PlusIcon} onClick={() => { setReply(null); setOpen(true); }}>{t("Add PR")}</Button>
      <Dialog open={open} onClose={() => setOpen(false)} title={t("Add a PR to the merge train")} returnFocusRef={button}>
        <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-3">
          <p className="text-sm text-ink/70">{t("Approves its merge and queues it. A PR nobody started goes straight into the merge train; CI and a final check of the code still run before it lands.")}</p>
          <div className="flex flex-col gap-1">
            <label htmlFor={inputId} className="text-xs font-medium text-ink/70">{t("Pull request")}</label>
            <div className="flex gap-2">
              {mine.length > 1 && (
                <Select aria-label={t("Repo")} value={pick} onChange={(e) => setRepo(e.target.value)}>
                  {mine.map((r) => <option key={r} value={r}>{short(r)}</option>)}
                </Select>
              )}
              <Input id={inputId} autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder={t("#123, repo#123 or a link")} className="min-w-0 flex-1" />
            </div>
          </div>
          <div role="status" aria-live="polite" className={reply?.ok ? "whitespace-pre-line text-sm text-ink/80" : "whitespace-pre-line text-sm text-warn"}>{reply?.text ?? ""}</div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>{t("Close")}</Button>
            <Button type="submit" variant="primary" loading={busy} disabled={!text.trim()}>{t("Approve and queue")}</Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
