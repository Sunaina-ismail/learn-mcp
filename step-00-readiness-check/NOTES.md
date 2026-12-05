# Step 00: Readiness Check — Notes

**Done when:** My fork (`Sunaina-ismail/learn-mcp`) is synced with `upstream`, my local tool versions (`node`, `npm`, `git`, `npx wrangler`) are verified, all seven readiness checks pass, and `step-00-readiness-check/NOTES.md` is committed and tagged `step-00-done` in GitHub Desktop.

## Environment & Tool Versions

Verified locally on Windows (PowerShell):

- **Node.js (`node --version`):** `v26.13.1` *(meets requirement: Node 24.22.1+)*
- **npm (`npm --version`):** `11.6.2`
- **Git (`git --version`):** `git version 2.47.0.windows.1`
- **Wrangler (`npx wrangler --version`):** `4.171.0`
- **Repo & Skills check:** `.gitignore` ignores `.dev.vars`, `node_modules/`, and `.wrangler/`; `.claude/skills/` includes `build-mcp-server`, `build-mcp-app`, and `build-mcpb`.

## Seven Readiness Checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes | Reviewed GitHub Desktop diff, commit, `step-NN-done` tag, and push workflow in Step 00 README |
| 2. The terminal | Yes | Verified local tool versions and PowerShell environment variable scoping (`$env:STOCKROOM_ENV`) |
| 3. Reading TypeScript | Yes | Reviewed the Zod `safeParse`, `async/await`, and `fetch` error-handling check in Step 00 README |
| 4. HTTP, JSON and APIs | Yes | Reviewed HTTP status codes (`200`, `404`), `content-type`, JSON parsing, and `curl.exe` on Windows |
| 5. SQL basics | Yes | Reviewed `SELECT`, `JOIN`, `WHERE`, `GROUP BY`, and primary/foreign keys in Step 00 README |
| 6. Keeping secrets safe | Yes | Checked `.gitignore` (`.dev.vars`), `wrangler secret put`, and the immediate key-rotation rule |
| 7. Working with Claude / AI project | Yes | Reviewed workspace setup, the "never commit or push" rule, and `.claude/skills/` roles |

## Reflection

- **Learned:** Keeping secrets out of a public fork requires both `.gitignore` (`.dev.vars`) and rotating any leaked key right away, because deleting a commit does not remove an exposed secret from Git history; plus reviewing diffs and tagging `step-NN-done` in GitHub Desktop keeps me in control of every change.
- **Hard:** Moving to a clean fresh fork (`Sunaina-ismail/learn-mcp`) with `upstream` synced and checking Windows PowerShell specifics (`curl.exe` instead of `curl` alias, and verifying `npx wrangler` without global install) took extra care; I resolved it by verifying each tool version and keeping my backup separate from the active clone.
- **Next on my own:** Review the 2026-07-28 stateless MCP specification and Cloudflare's `createMcpHandler` docs before finalizing Step 01.
