/** Print an access token for a dev user: `npm run token -- alice`. */
const username = process.argv[2] ?? 'alice';
const issuerUrl = process.env.ISSUER_URL ?? 'http://localhost:4002';
const response = await fetch(`${issuerUrl}/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ grant_type: 'password', username }),
});
if (!response.ok) {
  console.error(`${issuerUrl}/token answered ${response.status}: ${await response.text()}`);
  process.exit(1);
}
process.stdout.write(((await response.json()) as { access_token: string }).access_token + '\n');
