/**
 * Troca o "code" do OAuth da Nuvemshop por um access_token permanente.
 *
 * Uso:
 *   NUVEMSHOP_CLIENT_ID=... NUVEMSHOP_CLIENT_SECRET=... npx tsx scripts/nuvemshop-token.ts <code>
 *
 * O "code" aparece na URL de redirecionamento depois que a loja instala o app
 * (expira em poucos minutos). A resposta traz access_token e user_id (= store id).
 */
const code = process.argv[2];
const clientId = process.env.NUVEMSHOP_CLIENT_ID;
const clientSecret = process.env.NUVEMSHOP_CLIENT_SECRET;

if (!code || !clientId || !clientSecret) {
  console.error("Uso: NUVEMSHOP_CLIENT_ID=... NUVEMSHOP_CLIENT_SECRET=... npx tsx scripts/nuvemshop-token.ts <code>");
  process.exit(1);
}

const res = await fetch("https://www.tiendanube.com/apps/authorize/token", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, grant_type: "authorization_code", code }),
});

const body = (await res.json()) as { access_token?: string; user_id?: number; scope?: string; error?: string; error_description?: string };
if (!res.ok || !body.access_token) {
  console.error("Falhou:", res.status, body.error ?? "", body.error_description ?? "");
  process.exit(1);
}

console.log("Coloque no seu .env:");
console.log(`NUVEMSHOP_STORE_ID=${body.user_id}`);
console.log(`NUVEMSHOP_ACCESS_TOKEN=${body.access_token}`);
console.log(`(escopos concedidos: ${body.scope})`);
