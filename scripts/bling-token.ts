/**
 * Obtém o refresh token inicial do Bling (API v3) para um app privado.
 *
 * Passo 1, sem argumento: mostra o link de autorização.
 *   node --env-file=.env --import tsx scripts/bling-token.ts
 * Abra o link e autorize. Você será redirecionado para uma URL com ?code=...
 *
 * Passo 2, com a URL inteira (ou só o code). O code expira em cerca de 1 minuto:
 *   node --env-file=.env --import tsx scripts/bling-token.ts "<url-de-redirecionamento>"
 *
 * Lê BLING_CLIENT_ID e BLING_CLIENT_SECRET do ambiente.
 */
import { randomBytes } from "node:crypto";

const clientId = process.env.BLING_CLIENT_ID;
const clientSecret = process.env.BLING_CLIENT_SECRET;

// Aceita o code puro ou a URL inteira de redirecionamento (mais rápido: não precisa recortar).
function extractCode(arg: string | undefined): string | undefined {
  if (!arg) return undefined;
  if (!arg.includes("code=")) return arg.trim();
  const url = new URL(arg.startsWith("http") ? arg : `https://x/?${arg}`);
  return url.searchParams.get("code") ?? undefined;
}

async function main(): Promise<number> {
  if (!clientId || !clientSecret) {
    console.error("Defina BLING_CLIENT_ID e BLING_CLIENT_SECRET no .env.");
    return 1;
  }

  const code = extractCode(process.argv[2]);
  if (!code) {
    const state = randomBytes(8).toString("hex");
    console.log("Abra este link no navegador logado no Bling e autorize o app:\n");
    console.log(`https://www.bling.com.br/Api/v3/oauth/authorize?response_type=code&client_id=${clientId}&state=${state}\n`);
    console.log("Depois copie a URL inteira da barra de endereço (com ?code=...) e rode de novo, entre aspas:");
    console.log('  node --env-file=.env --import tsx scripts/bling-token.ts "COLE_A_URL"');
    return 0;
  }

  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const res = await fetch("https://api.bling.com.br/Api/v3/oauth/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "1.0",
    },
    body: new URLSearchParams({ grant_type: "authorization_code", code }),
  });

  const body = (await res.json()) as { refresh_token?: string; error?: { description?: string; message?: string } };
  if (!res.ok || !body.refresh_token) {
    console.error("Falhou:", res.status, body.error?.description ?? body.error?.message ?? JSON.stringify(body));
    return 1;
  }

  console.log("Coloque no seu .env:");
  console.log(`BLING_REFRESH_TOKEN=${body.refresh_token}`);
  console.log("(o sincronizador renova e guarda os próximos tokens sozinho no banco local)");
  return 0;
}

// exitCode em vez de process.exit evita um erro de asserção do Node no Windows após fetch.
process.exitCode = await main();
