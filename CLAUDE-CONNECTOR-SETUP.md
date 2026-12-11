# Connect the CRM to Claude (claude.ai)

Once this is set up, you can ask Claude questions about the CRM in plain English. Claude reads the live database and answers. It **can only read**: it cannot add, change or delete anything.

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

## Safety built in

- **Read-only:** every query runs in a MySQL read-only transaction and is rolled back, so the database refuses any write.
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
