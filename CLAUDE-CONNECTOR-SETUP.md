# Connect the CRM to Claude (claude.ai)

Once this is set up, you can ask Claude questions about the CRM in plain English. Claude reads the live database and answers. It can also make **single, checked edits**, such as adding a firm, changing a stage or logging a call (see "Editing" below). It can never delete anything.

Example questions:
- "How many meetings did each rep book this month vs their target?"
- "Which firms have been in Proposal for more than 30 days with no call since?"
- "Show total win amount by quarter for this financial year as a chart."

---

## 1. Deploy the update to Hostinger

Upload or push the changed files:
- `server/routes/mcp.js` (new)
- `server/index.js`
- `package.json`, `package-lock.json`, `server/package.json`, `server/package-lock.json` (these add the `@modelcontextprotocol/sdk` and `zod` packages)

Then run `npm install` on Hostinger, or redeploy the Node.js app so packages are installed.

## 2. Create the secret key

Run this on any computer with Node installed to generate a random key:

```
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

In **Hostinger → your Node.js app → Environment variables**, add:

| Name | Value |
|---|---|
| `MCP_SECRET` | the 64-character key from above |

Restart the app.

> The connector stays **switched off** until `MCP_SECRET` is set (at least 32 characters). To switch it off again, delete the variable and restart.

## 3. Add the connector in Claude

Your connector URL is:

```
https://<your-crm-domain>/mcp/<MCP_SECRET>
```

Replace `<your-crm-domain>` with the domain the CRM opens on and `<MCP_SECRET>` with your key.

Treat this URL like a password: anyone who has it can read the CRM data. Share it only with the people who need it, and never post it in chats, emails or tickets.

In claude.ai:
1. Go to **Settings → Connectors → Add custom connector**.
2. Enter the name `DiTech CRM` and paste the URL.
3. In a new chat, open the tools menu, make sure **DiTech CRM** is enabled, and ask a question.

Each person uses their own Claude account and adds the connector the same way.

## 4. Check that it works

Ask Claude: *"Using DiTech CRM, how many firms are in each stage?"*

Claude should first call `describe_crm`, then `run_query`, and answer with the counts.

Every query Claude runs is recorded in `audit_log` with action `mcp.query`, so you can see exactly what was read.

---

## Editing

Claude can make these changes, one record at a time:

| Action | What it does |
|---|---|
| `add_firm` | Adds a firm, optionally with its main contact. Refuses if a firm with the same name already exists, unless you confirm it's a different firm. |
| `update_firm` | Changes a firm's stage, win amount, follow-up or last-contact date, assigned rep, ★ good-lead flag, details or notes. "Add a note" keeps the old notes and adds a dated line. |
| `add_contact` | Adds a person to a firm, optionally as the main contact. |
| `log_activity` | Logs a call, follow-up, LinkedIn message, email or meeting, the same way Call Tracker does. It also updates the firm's last contact, and its follow-up date and stage if given. |
| `add_reminder` | Creates a follow-up, meeting, task, LinkedIn or proposal reminder for a rep. |
| `complete_reminder` | Marks a reminder done, or re-opens it. |

### Uploading a sheet or list

When someone gives Claude a sheet, CSV or pasted list, Claude **does not change the CRM straight away**. It first runs `check_sheet`, which only reads, and reports for every row:
- **New:** the firm isn't in the CRM yet.
- **Already in CRM (same):** nothing to do.
- **Already in CRM (different):** shows each difference, for example "city: sheet Leeds, CRM Gotham City".
- **Likely match:** the name is spelled differently from an existing firm, for example "Smith & Co" vs "Smith and Co Ltd".
- **Problems to fix:** missing firm name, an invalid stage, a rep who isn't in the CRM, dates not in YYYY-MM-DD format, a bad email, the same firm twice in the sheet, and so on.

Claude then explains the problems and asks for **corrected data** in the CRM's Upload template format, or for exactly what to do. Nothing changes until someone confirms which rows and which changes to apply.

For large imports (more than about 25 new firms), use **Firms DB → Upload** in the CRM. Be aware that Upload **overwrites** existing firms that have the same name.

How it stays safe:
- **Confirm first:** Claude is told to describe the exact change and get your OK before making it. claude.ai also asks for permission the first time each action is used.
- **Checks:** stages, outcomes, rep names and dates are checked. If anything is wrong, **nothing is saved**.
- **No deletes or bulk changes:** these aren't possible through Claude. Use the CRM itself for those.
- **Audit trail:** every change is saved in `audit_log` as user **"Claude connector"**, with the old and new values, so any change can be checked or undone by hand.
- Changes show in the CRM after a page refresh.
- **Turn editing off** at any time: add the environment variable `MCP_READ_ONLY=1` in Hostinger and restart. Questions and reports keep working.

> Everyone with the connector URL can make edits. Share it only with people who should be able to change CRM data.

---

## Safety built in

- **`run_query` is read-only:** every query runs in a MySQL read-only transaction and is rolled back, so the database refuses any write. Edits only happen through the actions above.
- **Single queries only:** only one `SELECT` per call; no comments, file or lock functions, or system tables.
- **Private tables blocked:** `users` (logins and passwords), `audit_log` and `admin_settings` can't be read.
- **Limits:** at most 500 rows per query, with a 15-second timeout.
- **Wrong or missing key:** the endpoint answers "Not found".

### Optional extra layer: a SELECT-only database user

If Hostinger lets you create a MySQL user with only `SELECT` permission on `ditech_fao`, add these variables and restart:

| Name | Value |
|---|---|
| `MCP_DB_USER` | the read-only user |
| `MCP_DB_PASSWORD` | its password |

The connector will then use that user instead of the app's main one.

### Changing the key

If the URL leaks or someone leaves the team, set a new `MCP_SECRET`, restart the app, and have everyone update the URL in their Claude connector settings.
