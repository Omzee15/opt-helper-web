#!/bin/zsh
# Connects OptHelper's shared Telegram bot (phone control, netlify/functions/phone.mjs) to this site.
# Asks for the bot token from @BotFather without showing it, saves it in Netlify, points the bot's webhook
# at the site and rebuilds the site so it takes effect. Run it again after changing the token.
set -euo pipefail
cd "$(dirname "$0")"
SITE=https://opthelper.buildc3.tech
SITE_ID=$(plutil -extract siteId raw -o - .netlify/state.json)

read -rs "TOKEN?Paste the bot token from @BotFather (it stays hidden), then press Return: "
echo
TOKEN=${TOKEN//[[:space:]]/}
[[ "$TOKEN" =~ '^[0-9]+:[A-Za-z0-9_-]+$' ]] || { echo "That doesn't look like a bot token." >&2; exit 1; }

# Calls the Bot API with the token on stdin, so it doesn't show up in the process list.
bot() {
  local method=$1; shift
  print -r -- "url = \"https://api.telegram.org/bot$TOKEN/$method\"" | curl -sS -m 20 -K - "$@"
}
ok() { [[ $(print -r -- "$1" | plutil -extract ok raw -o - - 2>/dev/null) == true ]] }

ME=$(bot getMe)
ok "$ME" || { echo "Telegram didn't accept the token." >&2; exit 1; }
NAME=$(print -r -- "$ME" | plutil -extract result.username raw -o - -)
echo "Bot: @$NAME"
read -q "REPLY?Connect @$NAME to $SITE? Its messages will go to OptHelper. (y/n) " || { echo; exit 1; }
echo

SECRET=$(openssl rand -hex 32)
netlify env:set TELEGRAM_BOT_TOKEN "$TOKEN" --context production --secret --force >/dev/null
netlify env:set TELEGRAM_WEBHOOK_SECRET "$SECRET" --context production --secret --force >/dev/null
netlify env:set TELEGRAM_BOT_USERNAME "$NAME" --force >/dev/null
echo "Saved in Netlify."

R=$(bot setWebhook -H 'content-type: application/json' \
  -d "{\"url\":\"$SITE/api/phone/telegram\",\"secret_token\":\"$SECRET\",\"allowed_updates\":[\"message\",\"callback_query\"],\"drop_pending_updates\":true}")
ok "$R" || { echo "Couldn't set the webhook: $R" >&2; exit 1; }
bot setMyCommands -H 'content-type: application/json' \
  -d '{"commands":[{"command":"open","description":"Open apps, sites or files on your Mac"},{"command":"search","description":"Search the web on your Mac"},{"command":"execute","description":"Plan a task to approve, then run it"},{"command":"snapshot","description":"Screenshot of your Mac'"'"'s screen"},{"command":"help","description":"How to link your Mac and what to send"},{"command":"unlink","description":"Stop this chat controlling your Mac"}]}' >/dev/null
echo "Webhook set."

# Functions only see new variables after a deploy.
netlify api createSiteBuild --data "{\"site_id\":\"$SITE_ID\"}" >/dev/null
echo "Rebuilding the site. The bot answers in about a minute."
