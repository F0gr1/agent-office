export function redactSlack(value) {
  return String(value ?? '')
    .replace(/\b(?:ntn_|secret_)[\w-]+/gi, '[非表示]')
    .replace(/\b(?:xox[a-z]-|xapp-|xoxe[.-])[\w.-]+/gi, '[非表示]')
    .replace(/(?:https:\/\/hooks\.slack\.com\/\S+|wss:\/\/\S+)/gi, '[非表示]')
    .replace(/\b(Bearer|Basic)\s+[\w.\-+/=]+/gi, '$1 [非表示]')
    .replace(
      /\b((?:slack_)?(?:client_secret|signing_secret|access_token|refresh_token)["']?\s*[:=]\s*["']?)[^"'\s&,}]+/gi,
      '$1[非表示]',
    );
}
