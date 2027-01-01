import { useEffect, useRef, useState } from "react";
import { GitBranch, Plus, RefreshCw, Trash2, X } from "lucide-react";
import type { TeamWorkspaceApi } from "../../../../preload/team-workspace";
import type { TeamRequest, TeamSnapshot } from "../../../../shared/ipc/team-workspace";
import type { LanguageMode } from "../../language";

export function TeamSettings({ language, api = window.sessionSearch.teamWorkspace }: { language: LanguageMode; api?: TeamWorkspaceApi }) {
  const l = (en: string, zh: string) => language === "zh" ? zh : en;
  const [snapshot, setSnapshot] = useState<TeamSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [editor, setEditor] = useState<"team" | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [teamForm, setTeamForm] = useState({ name: "", repository: "", transport: "https" as "https" | "ssh" });
  const running = useRef(false);
  const alive = useRef(false);
  const firstInput = useRef<HTMLInputElement>(null);
  const editorElement = useRef<HTMLFormElement>(null);
  const config = snapshot?.config;
  const enabled = Boolean(config?.teamEnabled);
  const teams = config?.teams ?? [];
  const locked = !snapshot || busy || Boolean(snapshot.busy);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    editorElement.current?.scrollIntoView?.({ block: "nearest" });
    firstInput.current?.focus({ preventScroll: true });
  }, [editor]);
  useEffect(() => {
    let active = true;
    void api.request({ action: "snapshot" }).then((reply) => {
      if (!active) return;
      if (!reply.ok) setError(reply.error.message);
      else if (reply.data.kind === "snapshot") setSnapshot(reply.data.value);
    }).catch(() => { if (active) setError(l("Could not load team settings. Retry with Refresh.", "团队设置读取失败，请点击刷新重试。")); });
    return () => { active = false; };
  }, [api, refreshKey]);
  async function run(request: TeamRequest) {
    if (running.current) return;
    running.current = true;
    setBusy(true); setError(null); setFeedback(null);
    try {
      const reply = await api.request(request);
      if (!alive.current) return;
      if (!reply.ok) { setError(reply.error.message); return; }
      if (reply.data.kind === "snapshot") {
        setSnapshot(reply.data.value);
        if (request.action === "add-team") { setTeamForm({ name: "", repository: "", transport: "https" }); setEditor(null); }
        if (request.action === "remove-team") setConfirmRemoveId(null);
        setFeedback(
          request.action === "add-team"
            ? l("Team saved. Open Team Space to browse assets and connect working directories.", "团队已连接。进入「团队空间」浏览资产、接入工作目录。")
            : request.action === "remove-team"
              ? l("Team repository disconnected. Local files and the remote repository were kept.", "已断开团队仓库。本地工作目录文件和远端仓库均已保留。")
              : l("Saved.", "已保存。"),
        );
      }
    } catch { if (alive.current) setError(l("Could not save. Refresh and try again.", "操作未完成，请刷新后重试。")); }
    finally { running.current = false; if (alive.current) setBusy(false); }
  }
  return <section className="settings-pane team-settings">
    <header className="settings-pane-head settings-pane-head-row">
      <div><h3>{l("Team", "团队")}</h3><p>{l("Connect your teams here; choose working directories in Team Space.", "在这里连接团队，在团队空间管理资产和工作目录。")}</p></div>
      <button type="button" className="team-settings-icon" aria-label={l("Refresh team settings", "刷新团队设置")} title={l("Refresh", "刷新")} disabled={busy} onClick={() => { setError(null); setRefreshKey((value) => value + 1); }}><RefreshCw size={15} /></button>
    </header>
    <label className="settings-field settings-toggle">
      <span className="settings-field-text"><span className="settings-field-title">{l("Enable team features", "启用团队功能")}</span><span className="settings-field-sub">{l("Browse shared assets in Team Space. Sessions are never uploaded automatically.", "在团队空间中使用共享资产，Session 不会自动分享。")}</span></span>
      <input aria-label={l("Enable team features", "启用团队功能")} type="checkbox" className="switch" checked={enabled} disabled={locked} onChange={(event) => void run({ action: "enable", enabled: event.currentTarget.checked })} />
    </label>
    <details className="team-settings-guide">
      <summary>{l("Setup & privacy guide", "接入说明与隐私边界")}</summary>
      <ul>
        <li>{l("Empty repositories are automatically initialized on your first sync.", "连接空白 GitHub 仓库后，首次同步时会自动完成目录初始化。")}</li>
        <li>{l("Requires local git access; gh CLI (gh auth login) is used for HTTPS authentication and pull-request review flows.", "依赖本机 git 权限；HTTPS 认证与 PR 审核流程会使用 gh CLI（请先执行 gh auth login）。")}</li>
        <li>{l("Sessions are strictly manual-only: nothing is uploaded automatically unless you explicitly select and confirm a share.", "会话严格保持手动分享：除非你主动勾选并确认提交，否则不会自动上传任何会话。")}</li>
      </ul>
    </details>
    {locked && snapshot && <p role="status" className="team-settings-message">{l("Saving or completing a team operation…", "正在处理团队操作…")}</p>}
    {error && <p role="alert" className="team-settings-message is-error">{error}</p>}
    {feedback && <p role="status" className="team-settings-message">{feedback}</p>}
    <section className="team-settings-section" aria-label={l("Team repositories", "团队仓库")}>
      <header><h4>{l("Team repositories", "团队仓库")}<span>{teams.length}</span></h4><button type="button" className="team-settings-add" disabled={locked} onClick={() => { setEditor("team"); setError(null); setFeedback(null); }}><Plus size={14} />{l("Connect team", "连接团队")}</button></header>
      {editor === "team" && <form ref={editorElement} className="team-settings-editor" onSubmit={(event) => { event.preventDefault(); void run({ action: "add-team", repository: teamForm.repository, transport: teamForm.transport, name: teamForm.name.trim() || undefined }); }}>
        <header><strong>{l("Connect a team repository", "连接团队仓库")}</strong><button type="button" className="team-settings-icon" disabled={locked} aria-label={l("Cancel connecting a team", "取消连接团队")} onClick={() => setEditor(null)}><X size={15} /></button></header>
        <label>{l("Repository URL", "仓库地址")}<input ref={firstInput} required disabled={locked} maxLength={2048} value={teamForm.repository} onChange={(event) => { const repository = event.currentTarget.value; setTeamForm({ ...teamForm, repository, transport: /^(git@|ssh:\/\/)/i.test(repository.trim()) ? "ssh" : "https" }); }} placeholder="https://github.com/your-team/ai-assets" /></label>
        <label>{l("Display name (optional)", "显示名称（选填）")}<input disabled={locked} maxLength={200} value={teamForm.name} onChange={(event) => setTeamForm({ ...teamForm, name: event.currentTarget.value })} placeholder={l("Use repository name", "默认使用仓库名称")} /></label>
        <details><summary>{l("Connection options", "连接选项")}</summary><label>{l("Connection", "连接方式")}<select disabled={locked} value={teamForm.transport} onChange={(event) => setTeamForm({ ...teamForm, transport: event.currentTarget.value as "https" | "ssh" })}><option value="https">HTTPS</option><option value="ssh">SSH</option></select></label></details>
        <p>{l("GitHub HTTPS or SSH. Uses local Git access; saving does not download assets or grant membership.", "支持 GitHub HTTPS / SSH，沿用本机 Git 权限。保存后可在「团队空间」中手动同步。")}</p>
        <footer><button type="button" className="settings-action-button" disabled={locked} onClick={() => setEditor(null)}>{l("Cancel", "取消")}</button><button type="submit" className="settings-action-button is-primary" disabled={locked}>{l("Save repository", "保存仓库")}</button></footer>
      </form>}
      {!teams.length && editor !== "team" && <p className="team-settings-empty">{l("Connect an existing team repository to get started.", "粘贴已有的团队仓库地址，即可开始配置。")}</p>}
      {teams.map((team) => (
        <div className="team-settings-item" key={team.id}>
          <span className="team-settings-item-icon"><GitBranch size={16} /></span>
          <div className="team-settings-item-copy">
            <strong>{team.name}</strong>
            <small title={team.repository}>{team.repository}</small>
            <details>
              <summary>{l("Connection options", "连接选项")}</summary>
              <label>
                {l("Connection", "连接方式")}
                <select
                  disabled={locked}
                  aria-label={l("Connection for ", "连接方式：") + team.name}
                  value={team.transport ?? "https"}
                  onChange={(event) => void run({ action: "team-transport", id: team.id, transport: event.currentTarget.value as "https" | "ssh" })}
                >
                  <option value="https">HTTPS</option>
                  <option value="ssh">SSH</option>
                </select>
              </label>
            </details>
            {confirmRemoveId === team.id ? (
              <div className="team-settings-remove-confirm" role="group" aria-label={l(`Confirm disconnecting ${team.name}`, `确认断开 ${team.name}`)}>
                <span>{l("Disconnect this repository? Local connection config will be removed; working directory files and the remote repository are kept.", "断开此仓库？仅移除本地连接配置，不删除工作目录文件或远端仓库。")}</span>
                <button
                  type="button"
                  className="settings-action-button team-settings-danger-btn"
                  disabled={locked}
                  onClick={() => void run({ action: "remove-team", teamId: team.id, repository: team.repository })}
                >
                  {l("Confirm disconnect", "确认断开")}
                </button>
                <button
                  type="button"
                  className="settings-action-button"
                  disabled={locked}
                  onClick={() => setConfirmRemoveId(null)}
                >
                  {l("Cancel", "取消")}
                </button>
              </div>
            ) : null}
          </div>
          <button
            type="button"
            className="team-settings-icon team-settings-remove"
            disabled={locked}
            aria-label={l("Disconnect team: ", "断开团队：") + team.name}
            title={l("Disconnect repository…", "断开团队仓库…")}
            onClick={() => setConfirmRemoveId((current) => current === team.id ? null : team.id)}
          >
            <Trash2 size={14} />
          </button>
        </div>
      ))}
    </section>
    <p className="team-settings-footnote">{enabled ? l("Open Team Space to browse shared assets and connect working directories.", "连接后，在「团队空间」浏览共享资产、接入工作目录。") : l("Team features are off. Saved repositories and local installations are kept.", "团队功能已关闭，仓库配置和已有本地安装会保留。")}</p>
  </section>;
}
