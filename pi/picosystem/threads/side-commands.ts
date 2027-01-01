import { randomUUID } from "node:crypto";
import { realpathSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CURRENT_SESSION_VERSION, getPackageDir, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { canonical, Exchanges, origin } from "./side-context.ts";
import type { Member } from "./member.ts";
import { latest, receiver } from "./side-delivery.ts";
import { saveStatus } from "./side-save.ts";
import { addSide, listSides, openSide, seed, withSides, type Side } from "./sides.ts";
import { check } from "./store.ts";
import { focus, here, launchSide } from "./tmux.ts";

export function registerSides(pi: ExtensionAPI, agent: string, current: () => Member | undefined,
  acquire: (ctx: ExtensionContext) => Member) {
  const listen = receiver(pi, agent, acquire);
  const exchanges = new Exchanges();
  pi.on("session_start", (_, ctx) => exchanges.restore(ctx.sessionManager));
  pi.on("before_agent_start", (_, ctx) => exchanges.start(ctx.sessionManager));
  pi.on("agent_settled", ({ aborted }, ctx) => exchanges.settled(ctx.sessionManager, aborted));
  pi.on("session_before_switch", ({ targetSessionFile }, ctx) => {
    if (targetSessionFile && dirname(canonical(targetSessionFile)) === join(realpathSync(agent), "sides")) {
      ctx.ui.notify("Reopen side chats with /sides ID", "error");
      return { cancel: true };
    }
  });

  function command(ctx: ExtensionCommandContext, question: string, reopen?: string) {
    let unpublished: string | undefined;
    try {
      check(ctx.mode === "tui" && ctx.sessionManager.getSessionFile(), "Use a saved interactive Pi. Run /immortalize first.");
      const member = current();
      // The keystrokes were a submitted command, not a draft. Actual pins,
      // queued input, dialogs and editor text still independently hold closure.
      if (member) member.editing = false;
      const source = here();
      check(source, "Side chats require tmux");
      const result = withSides(agent, (db, dir) => {
        let side: Side;
        if (reopen !== undefined) {
          const matches = listSides(db).filter(s => s.id.startsWith(reopen));
          if (!reopen) {
            ctx.ui.notify(["Reopen with /sides ID", ...matches.map(s =>
              `${s.id.slice(0, 12)}  ${s.created}  ${s.parent.cwd}  parent ${s.parent.id.slice(0, 8)} · ${saveStatus(db, s)}`)].join("\n"), "info");
            return;
          }
          check(matches.length === 1, "Expected one matching side ID from /sides");
          side = matches[0];
        } else {
          check(ctx.model, "Select a model first");
          check(ctx.model.provider !== "harness", "Choose a regular Pi model before opening a side chat.");
          const job = member && latest(member.db, member.id);
          const parent = origin(ctx.sessionManager, job && { id: job.id, revision: job.revision });
          check(parent.cwd === realpathSync(ctx.cwd), "Original session directory changed");
          const id = randomUUID();
          side = { id, file: join(dir, `${id}.jsonl`), created: new Date().toISOString(), parent,
            provider: ctx.model.provider, modelId: ctx.model.id, thinking: pi.getThinkingLevel() };
          seed(side, CURRENT_SESSION_VERSION, exchanges.snapshot(ctx));
          unpublished = side.file;
          addSide(db, side);
        }
        check(side.provider !== "harness", "Native agents cannot run in a side chat.");
        const pane = openSide(db, side, question, token => launchSide(source, side.parent.cwd, realpathSync(agent),
          fileURLToPath(new URL("./side-run.ts", import.meta.url)), realpathSync(join(getPackageDir(), "dist/index.js")), token));
        return { side, pane };
      });
      unpublished = undefined;
      if (result) {
        if (result.side.parent.id === ctx.sessionManager.getSessionId()) listen(ctx);
        ctx.ui.notify(`Side ${result.side.id.slice(0, 12)} · reopen with /sides ID`, "info");
        focus(result.pane);
      }
    } catch (error) {
      // A rolled-back ticket can't be claimed, even after a tmux timeout.
      if (unpublished) unlinkSync(unpublished);
      ctx.ui.notify(`Side chat: ${error}`, "error");
    }
  }
  pi.registerCommand("side", { description: "Open an independent read-only chat [literal question]",
    handler: async (args, ctx) => command(ctx, args) });
  pi.registerCommand("sides", { description: "List or reopen a side chat [ID]",
    handler: async (args, ctx) => command(ctx, "", args.trim()) });
}
