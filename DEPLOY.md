# Deployment Guide — Production Chatbot with API Key Protection

## How it works

```
Client's Website                  Your Vercel Project
┌─────────────────┐              ┌─────────────────────────────────┐
│                  │              │                                 │
│  <script src=   │              │  public/                        │
│   "embed.js">   │─── loads ───▶│    widget.html  (chat UI)       │
│                  │              │    embed.js     (loader)        │
│                  │              │                                 │
└─────────────────┘              │  api/                           │
                                 │    chat.js  (serverless fn)     │
  User types a message           │      │                          │
         │                       │      │  CLAUDE_API_KEY is here  │
         ▼                       │      │  (env variable, hidden)  │
  widget.html sends              │      │                          │
  POST /api/chat ───────────────▶│      ▼                          │
  (no API key in request)        │  Calls Claude API with key      │
                                 │      │                          │
  Gets response back ◀───────────│      │                          │
  Displays in chat               │  Returns AI response only      │
                                 │  (no key, no usage data)        │
└─────────────────────────────────┘
```

Your API key NEVER leaves the server. The browser only talks to `/api/chat`.

## Step-by-step deployment

### Prerequisites
- Node.js installed (v18+)
- A Vercel account (free at vercel.com)
- Your Claude API key from console.anthropic.com

### Step 1: Install Vercel CLI
```bash
npm install -g vercel
```

### Step 2: Navigate to the project
```bash
cd chatbot-production
```

### Step 3: Log in to Vercel
```bash
vercel login
```
Follow the prompts to authenticate with your Vercel account.

### Step 4: Deploy (first time)
```bash
vercel
```
Vercel will ask:
- Set up and deploy? **Y**
- Which scope? Select your account
- Link to existing project? **N**
- Project name? e.g. `smiths-plumbing-chatbot`
- In which directory is your code? `.` (current directory)
- Override settings? **N**

### Step 5: Add your API key as an environment variable
```bash
vercel env add CLAUDE_API_KEY
```
- Select: Production, Preview, Development
- Paste your API key when prompted

Or do it in the Vercel dashboard:
1. Go to your project → Settings → Environment Variables
2. Add `CLAUDE_API_KEY` = your key
3. Add `ALLOWED_ORIGINS` = your client's website URL (optional but recommended)

### Step 6: Deploy to production
```bash
vercel --prod
```

### Step 7: Test it
Visit `https://your-project.vercel.app/widget.html` — you should see the chatbot.
Type a message — it should respond via Claude without exposing your API key.

### Step 8: Give the client their embed code
```html
<script src="https://your-project.vercel.app/embed.js"></script>
```

## For each new client

1. Update `public/widget.html` CONFIG section with their business details
2. Deploy a new Vercel project:
   ```bash
   cp -r chatbot-production riverside-dental
   cd riverside-dental
   # Edit public/widget.html with dental practice config
   vercel  # Creates new project
   vercel env add CLAUDE_API_KEY
   vercel env add ALLOWED_ORIGINS  # Set to client's domain
   vercel --prod
   ```
3. Give them their embed script URL

Alternatively, you can serve multiple clients from one Vercel project by
using different HTML files (e.g., widget-smiths.html, widget-riverside.html)
and different embed scripts pointing to the correct file.

## Security features built in

| Feature | What it does |
|---------|-------------|
| Server-side API key | Key is in env vars, never sent to browser |
| Origin checking | Only allowed websites can call your API |
| Rate limiting | 20 requests/minute per IP (configurable) |
| Message length cap | Blocks messages over 5,000 characters |
| Conversation cap | Limits to 50 messages per conversation |
| Input validation | Checks message format before forwarding |
| Error sanitisation | Internal errors never exposed to users |

## Monitoring costs

Check your Claude API usage at console.anthropic.com → Usage.
Set a monthly spending cap under Settings → Billing → Spending Limit.

Typical costs:
- 100 conversations/month: ~£1-2
- 500 conversations/month: ~£5-10
- 1,000 conversations/month: ~£10-20

## Troubleshooting

**Bot says "AI service temporarily unavailable"**
→ Check your CLAUDE_API_KEY is set correctly in Vercel env vars
→ Check your Anthropic account has billing set up and hasn't hit its limit

**Bot doesn't load on client's website**
→ Check ALLOWED_ORIGINS includes their domain (with https://)
→ Check the embed.js URL is correct

**CORS errors in browser console**
→ Add the client's domain to ALLOWED_ORIGINS env var
→ Redeploy: `vercel --prod`

**Rate limit errors**
→ Increase RATE_LIMIT_PER_MINUTE env var (default: 20)
→ Or check if a bot/scraper is hitting your endpoint
