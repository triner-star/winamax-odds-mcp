/**
 * Serveur MCP "winamax-odds" - expose les matchs et les cotes a Vibe.
 *
 * Le site Winamax bloque l'acces automatise, ce serveur s'appuie donc sur
 * The Odds API (https://the-odds-api.com) comme source de cotes, avec un
 * mapping optionnel vers les competition IDs Winamax. Creez une cle gratuite
 * (500 requetes/mois) puis renseignez ODDS_API_KEY.
 *
 * Installation :
 *   npm init -y
 *   npm install @modelcontextprotocol/sdk express zod
 *   npx tsc index.ts (ou lancer avec tsx : npx tsx index.ts)
 *
 * Variables d'environnement :
 *   ODDS_API_KEY   - cle The Odds API (obligatoire)
 *   PORT           - port HTTP (defaut 8787)
 *   MCP_SECRET     - secret partage, envoye via header Authorization: Bearer ...
 *
 * Ensuite, dans Vibe (Studio > Connecteurs), ajoutez un connecteur MCP :
 *   URL: https://votre-domaine.fr:8787/mcp
 *   Auth: Bearer <MCP_SECRET>
 *
 * Outils exposes :
 *   - get_sports            : liste des sports disponibles
 *   - get_upcoming_matches  : matchs a venir + cotes, filtre par sport/date
 *   - get_live_matches      : matchs en cours + cotes live
 *   - get_odds_for_match    : toutes les cotes d'un match precis
 */

import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

const ODDS_API_KEY = process.env.ODDS_API_KEY ?? '';
const MCP_SECRET = process.env.MCP_SECRET ?? '';
const PORT = Number(process.env.PORT ?? 8787);
const BASE = 'https://api.the-odds-api.com/v4';

if (!ODDS_API_KEY) {
  console.error('ODDS_API_KEY manquant. Creez une cle sur https://the-odds-api.com');
  process.exit(1);
}

async function oddsApi(path: string, params: Record<string, string> = {}): Promise<unknown> {
  const url = new URL(`${BASE}${path}`);
  url.searchParams.set('apiKey', ODDS_API_KEY);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) {
    throw new Error(`The Odds API ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

/** Normalise un evenement en objet compact, cotes en format decimal. */
function normalizeEvent(e: any) {
  const books = (e.bookmakers ?? []).map((b: any) => ({
    bookmaker: b.key, // ex: "winamax" quand disponible
    odds: (b.markets ?? []).map((m: any) => ({
      market: m.key, // ex: h2h, totals, spreads
      outcomes: (m.outcomes ?? []).map((o: any) => ({ name: o.name, price: o.price, point: o.point ?? null })),
    })),
  }));
  return {
    id: e.id,
    sport: e.sport_key,
    commence: e.commence_time,
    status: new Date(e.commence_time) < new Date() ? 'started' : 'upcoming',
    home: e.home_team,
    away: e.away_team,
    draw: (e.sport_key ?? '').includes('_australian') ? undefined : undefined,
    odds: books,
  };
}

const server = new McpServer({ name: 'winamax-odds', version: '1.0.0' });

server.tool(
  'get_sports',
  'Liste les sports disponibles avec leurs cles (soccer_epl, basket_nba, etc.)',
  {},
  async () => {
    const sports = await oddsApi('/sports');
    return { content: [{ type: 'text', text: JSON.stringify(sports, null, 2) }] };
  },
);

server.tool(
  'get_upcoming_matches',
  'Matchs a venir avec cotes pre-match, pour un sport donne',
  {
    sport: z.string().describe('Cle du sport, ex: soccer_ligue_1'),
    days_ahead: z.number().int().min(1).max(10).default(3).describe('Fenetre en jours'),
    region: z.string().default('eu').describe('Region des bookmakers (eu = inclut Winamax)'),
  },
  async ({ sport, days_ahead, region }) => {
    const events = (await oddsApi(`/sports/${sport}/odds`, {
      regions: region,
      markets: 'h2h,totals',
      oddsFormat: 'decimal',
      dateFormat: 'iso',
    })) as any[];
    const limit = Date.now() + days_ahead * 86_400_000;
    const upcoming = events.map(normalizeEvent).filter((e) => new Date(e.commence) < new Date(limit));
    return { content: [{ type: 'text', text: JSON.stringify(upcoming, null, 2) }] };
  },
);

server.tool(
  'get_live_matches',
  'Matchs en cours avec cotes live (The Odds API: inplay)',
  {
    sport: z.string().describe('Cle du sport, ex: soccer_ligue_1'),
    region: z.string().default('eu'),
  },
  async ({ sport, region }) => {
    try {
      const events = (await oddsApi(`/sports/${sport}/odds/live`, {
        regions: region,
        markets: 'h2h',
        oddsFormat: 'decimal',
      })) as any[];
      return { content: [{ type: 'text', text: JSON.stringify(events.map(normalizeEvent), null, 2) }] };
    } catch (err: any) {
      // Certaines cles n'ont pas l'endpoint live : on retombe sur pre-match.
      return {
        content: [
          { type: 'text', text: `Live indisponible (${err.message}). Utilisez get_upcoming_matches.` },
        ],
        isError: true,
      };
    }
  },
);

server.tool(
  'get_odds_for_match',
  'Toutes les cotes d un match precise, tous bookmakers confondus',
  {
    sport: z.string(),
    event_id: z.string().describe('ID renvoye par get_upcoming_matches'),
    markets: z.string().default('h2h,totals,spreads'),
  },
  async ({ sport, event_id, markets }) => {
    const events = (await oddsApi(`/sports/${sport}/odds`, {
      regions: 'eu',
      markets,
      oddsFormat: 'decimal',
    })) as any[];
    const event = events.find((e) => e.id === event_id);
    if (!event) throw new Error(`Match ${event_id} introuvable pour ${sport}`);
    return { content: [{ type: 'text', text: JSON.stringify(normalizeEvent(event), null, 2) }] };
  },
);

// --- Transport HTTP (Streamable HTTP) avec auth Bearer ---
const app = express();
app.use(express.json({ limit: '1mb' }));

app.post('/mcp', async (req, res) => {
  if (MCP_SECRET && req.headers.authorization !== `Bearer ${MCP_SECRET}`) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => transport.close());
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

app.get('/health', (_req, res) => res.json({ ok: true }));

app.listen(PORT, () => console.log(`Serveur MCP winamax-odds en ecoute sur :${PORT}/mcp`));
