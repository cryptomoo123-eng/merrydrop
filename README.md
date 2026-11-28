# MerryDrop 🎁

A Christmas rewards Telegram mini app. People open it from Telegram, complete tasks, earn naira, and request a bank withdrawal. You review and pay withdrawals by hand from the admin panel.

## What it does

- **Sign-in:** automatic through Telegram. Each person is one Telegram account, verified with Telegram's signature, so it can't be faked from a browser.
- **Tasks (three kinds):**
  - **Telegram join:** the bot checks membership itself and pays instantly. Make the bot an admin of that group or channel.
  - **Open a link:** pays after the person has had it open for 15 seconds (`VISIT_SECONDS`).
  - **Proof:** the person submits text proof (for example their Foresharp username) and you approve or reject it. Identical proof from two accounts is flagged.
- **Referrals:** each user gets a link. They earn `REF_BONUS` when a friend joins with it **and completes their first task**, so empty sign-ups pay nothing.
- **Wallet:** minimum withdrawal `MIN_WITHDRAW`, one pending request at a time, Nigerian bank details. The amount leaves their balance when they request. If you decline, it goes back.
- **Safety limits:**
  - `BUDGET` is the total naira the app can ever credit. When it's used up, tasks stop paying and users see that the pool is claimed.
  - `DAILY_CAP` is the most one person can earn in a day.
  - A bank account used by more than one Telegram account is flagged on the withdrawal.
- **Admin (`/admin`):** live stats and budget, add, pause or resume tasks, review proofs, pay or decline withdrawals, find and ban users. Users get a Telegram message when a proof is approved or a withdrawal is paid.

## Go live (about 30 minutes)

1. **Create the bot.** In Telegram, message @BotFather, send `/newbot`, and keep the token. Name it MerryDrop.
2. **Database.** Create a free MongoDB Atlas cluster and copy the connection string.
3. **Deploy.** Push this folder to a GitHub repo, then in Render choose New > Blueprint and pick the repo. Fill in `BOT_TOKEN`, `BOT_USERNAME`, `MONGODB_URI`, and `APP_URL` (the Render URL, set after the first deploy).
4. **Connect the mini app.** In @BotFather run `/newapp`, pick your bot, and set the URL to your `APP_URL`. The server also sets the bot's menu button automatically.
5. **Add tasks.** Open `APP_URL/admin`, sign in with `ADMIN_TOKEN` (in Render's environment tab), and add your tasks. For Telegram join tasks, add the bot as an admin of each group or channel.
6. **Test with $0 risk.** Do a task from your own Telegram, withdraw, and mark it paid in the admin panel.

## Run locally

```
npm install
node server.js --dev
```

Open `http://localhost:8790/?dev=1001` to act as test user 1001 (add `&ref=ref_1002` to test referrals), and `http://localhost:8790/admin` with password `dev`. Dev mode skips Telegram sign-in and the membership check, so never use it in production. Local data is saved in `data/`.
