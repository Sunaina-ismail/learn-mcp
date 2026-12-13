function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title} — Stockroom Inventory</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 1.25rem;
      background: #0f172a;
      color: #f8fafc;
    }
    .card {
      width: 100%;
      max-width: 420px;
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 14px;
      padding: 1.5rem;
      box-shadow: 0 20px 50px rgba(0,0,0,0.35);
    }
    h1 { margin: 0 0 0.35rem; font-size: 1.35rem; }
    p.sub { margin: 0 0 1.2rem; color: #94a3b8; font-size: 0.92rem; line-height: 1.4; }
    .tabs { display: flex; gap: 0.5rem; margin-bottom: 1rem; }
    .tab {
      flex: 1; padding: 0.55rem; border-radius: 8px; border: 1px solid #334155;
      background: transparent; color: #cbd5e1; cursor: pointer; font-weight: 600;
    }
    .tab.active { background: #2563eb; border-color: #2563eb; color: #fff; }
    label { display: block; font-size: 0.85rem; margin: 0.75rem 0 0.3rem; color: #cbd5e1; }
    input, select {
      width: 100%; box-sizing: border-box; padding: 0.65rem 0.75rem;
      border-radius: 8px; border: 1px solid #475569; background: #0f172a;
      color: #f8fafc; font-size: 0.95rem;
    }
    .actions { display: flex; gap: 0.6rem; margin-top: 1.25rem; }
    button.primary {
      width: 100%; padding: 0.7rem 1rem; border: 0; border-radius: 8px;
      background: #2563eb; color: #fff; font-weight: 600; font-size: 0.95rem; cursor: pointer;
    }
    button.secondary {
      width: 100%; padding: 0.7rem 1rem; border: 1px solid #475569; border-radius: 8px;
      background: transparent; color: #e2e8f0; font-weight: 600; font-size: 0.95rem; cursor: pointer;
    }
    .error { color: #fca5a5; font-size: 0.88rem; margin-top: 0.75rem; min-height: 1.1rem; }
    .box {
      background: #0f172a; border: 1px solid #334155; border-radius: 10px;
      padding: 0.75rem; margin: 0.75rem 0; font-size: 0.88rem;
    }
    ul.scopes { margin: 0.4rem 0 0; padding-left: 1.15rem; color: #cbd5e1; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <main class="card">${body}</main>
</body>
</html>`;
}

export function renderLoginPage(): string {
  return layout(
    "Sign in",
    `
    <h1>Stockroom Inventory Sign In</h1>
    <p class="sub">Sign in or create an account to connect Claude or ChatGPT to your company's inventory, suppliers, and purchase orders. A personal company is created automatically on sign-up.</p>
    <div class="tabs">
      <button type="button" class="tab active" id="tab-signin">Sign in</button>
      <button type="button" class="tab" id="tab-signup">Create account</button>
    </div>
    <form id="auth-form">
      <div id="name-wrap" class="hidden">
        <label for="name">Full name</label>
        <input id="name" name="name" type="text" autocomplete="name" placeholder="Ali Raza" />
      </div>
      <label for="email">Email</label>
      <input id="email" name="email" type="email" required autocomplete="email" placeholder="ali@karachifoods.pk" />
      <label for="password">Password</label>
      <input id="password" name="password" type="password" required minlength="8" autocomplete="current-password" placeholder="At least 8 characters" />
      <div class="actions">
        <button class="primary" type="submit" id="submit-btn">Sign in</button>
      </div>
      <div class="error" id="error-box"></div>
    </form>
    <script>
      let mode = "signin";
      const tabSignin = document.getElementById("tab-signin");
      const tabSignup = document.getElementById("tab-signup");
      const nameWrap = document.getElementById("name-wrap");
      const nameInput = document.getElementById("name");
      const submitBtn = document.getElementById("submit-btn");
      const errBox = document.getElementById("error-box");

      function setMode(next) {
        mode = next;
        errBox.textContent = "";
        tabSignin.classList.toggle("active", next === "signin");
        tabSignup.classList.toggle("active", next === "signup");
        nameWrap.classList.toggle("hidden", next === "signin");
        nameInput.required = next === "signup";
        submitBtn.textContent = next === "signin" ? "Sign in" : "Create account & continue";
      }

      tabSignin.addEventListener("click", () => setMode("signin"));
      tabSignup.addEventListener("click", () => setMode("signup"));

      document.getElementById("auth-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        errBox.textContent = "";
        submitBtn.disabled = true;

        const email = document.getElementById("email").value.trim();
        const password = document.getElementById("password").value;
        const name = nameInput.value.trim();
        const oauthQuery = window.location.search.startsWith("?") ? window.location.search.slice(1) : "";

        const endpoint = mode === "signin" ? "/api/auth/sign-in/email" : "/api/auth/sign-up/email";
        const payload = mode === "signin"
          ? { email, password, ...(oauthQuery ? { oauth_query: oauthQuery } : {}) }
          : { name, email, password, ...(oauthQuery ? { oauth_query: oauthQuery } : {}) };

        try {
          const res = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify(payload),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            errBox.textContent = data.message || data.error_description || "Authentication failed.";
            submitBtn.disabled = false;
            return;
          }
          if (data && data.redirect && data.url) {
            window.location.href = data.url;
            return;
          }
          if (oauthQuery) {
            window.location.href = "/api/auth/oauth2/authorize?" + oauthQuery;
            return;
          }
          window.location.href = "/consent";
        } catch (err) {
          errBox.textContent = "Network error while signing in.";
          submitBtn.disabled = false;
        }
      });
    </script>
    `,
  );
}

export function renderConsentPage(): string {
  return layout(
    "Authorize connector",
    `
    <h1>Authorize Stockroom Inventory</h1>
    <p class="sub">Review the company and permissions requested by your AI client before granting inventory access.</p>
    <div class="box">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;">
        <div><strong>Signed in as:</strong> <span id="user-email">Loading...</span></div>
        <button type="button" id="switch-account-btn" style="background:transparent;border:1px solid #475569;color:#93c5fd;border-radius:6px;padding:0.25rem 0.55rem;font-size:0.78rem;cursor:pointer;">Switch account</button>
      </div>
      <label for="org-select">Company (tenant)</label>
      <select id="org-select"></select>
    </div>
    <div class="box">
      <strong>Requested scopes:</strong>
      <ul class="scopes" id="scope-list"></ul>
    </div>
    <div class="actions">
      <button type="button" class="secondary" id="deny-btn">Deny</button>
      <button type="button" class="primary" id="approve-btn">Allow access</button>
    </div>
    <div class="error" id="error-box"></div>
    <script>
      const params = new URLSearchParams(window.location.search);
      const oauthQuery = window.location.search.startsWith("?") ? window.location.search.slice(1) : "";
      const scopeList = document.getElementById("scope-list");
      const orgSelect = document.getElementById("org-select");
      const userEmail = document.getElementById("user-email");
      const errBox = document.getElementById("error-box");

      const scopes = (params.get("scope") || "openid profile email inventory:read inventory:write").split(/\s+/).filter(Boolean);
      for (const s of scopes) {
        const li = document.createElement("li");
        li.textContent = s;
        scopeList.appendChild(li);
      }

      async function loadContext() {
        try {
          const sessRes = await fetch("/api/auth/get-session", { credentials: "include" });
          const sess = await sessRes.json().catch(() => null);
          if (!sess || !sess.user) {
            window.location.href = "/login" + window.location.search;
            return;
          }
          userEmail.textContent = sess.user.email;

          const orgRes = await fetch("/api/auth/organization/list", { credentials: "include" });
          const orgs = await orgRes.json().catch(() => []);
          const activeId = sess.session && sess.session.activeOrganizationId;
          if (Array.isArray(orgs) && orgs.length > 0) {
            for (const org of orgs) {
              const opt = document.createElement("option");
              opt.value = org.id;
              opt.textContent = org.name;
              if (org.id === activeId) opt.selected = true;
              orgSelect.appendChild(opt);
            }
          } else {
            const opt = document.createElement("option");
            opt.value = "";
            opt.textContent = "Personal Company";
            orgSelect.appendChild(opt);
          }
        } catch {
          errBox.textContent = "Could not load your account details.";
        }
      }

      async function submitConsent(accept) {
        errBox.textContent = "";
        try {
          if (accept && orgSelect.value) {
            await fetch("/api/auth/organization/set-active", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              credentials: "include",
              body: JSON.stringify({ organizationId: orgSelect.value }),
            });
          }

          const res = await fetch("/api/auth/oauth2/consent", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({ accept, oauth_query: oauthQuery }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            errBox.textContent = data.message || data.error_description || "Consent request failed.";
            return;
          }
          if (data && data.url) {
            window.location.href = data.url;
          }
        } catch {
          errBox.textContent = "Network error submitting consent.";
        }
      }

      document.getElementById("approve-btn").addEventListener("click", () => submitConsent(true));
      document.getElementById("deny-btn").addEventListener("click", () => submitConsent(false));
      document.getElementById("switch-account-btn").addEventListener("click", async () => {
        try {
          await fetch("/api/auth/sign-out", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: "{}",
          });
        } catch {}
        window.location.href = "/login" + window.location.search;
      });
      loadContext();
    </script>
    `,
  );
}
