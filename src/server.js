const path = require('path');
const fs = require('fs');
const express = require('express');
const session = require('express-session');
const PgStore = require('connect-pg-simple')(session);
const bcrypt = require('bcryptjs');
const multer = require('multer');
const crypto = require('crypto');
const { pool, init } = require('./db');
const LIVRAISONS = ['Non livré', 'Partiellement livré', 'Livré'];
const REGLEMENTS = ['Réglé', 'Partiellement réglé', 'Non réglé'];
const { analyser, classer, extraireLignes, decouperPdf, extrairePages, regrouperPages, PAIEMENTS, lireNoteFrais, excelEnTexte, EXCEL } = require('./analyse');
const releves = require('./releves');
const { tamponner } = require('./tampon');
const { PDFDocument, degrees } = require('pdf-lib');
const sharp = require('sharp');
const { conformite, estRepas, SQL_A_COMPLETER } = require('./conformite');
const fournisseurs = require('./fournisseurs');
const boite = require('./boite');
const pennylane = require('./pennylane');

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.set('trust proxy', 1);
// Toujours en HTTPS en production (Heroku) : une page ouverte en http:// est redirigée, et le navigateur
// est prié de ne plus jamais utiliser http:// pour ce site (HSTS).
app.use((req, res, next) => {
  if (req.get('x-forwarded-proto') === 'http') return res.redirect(301, `https://${req.get('host')}${req.originalUrl}`);
  if (req.get('x-forwarded-proto') === 'https') res.set('Strict-Transport-Security', 'max-age=31536000');
  next();
});
app.use(express.urlencoded({ extended: false }));
app.use('/static', express.static(path.join(__dirname, 'public')));
app.get('/favicon.ico', (req, res) => res.redirect(301, '/static/favicon.svg'));

async function sessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  await pool.query('CREATE TABLE IF NOT EXISTS app_config (cle TEXT PRIMARY KEY, valeur TEXT NOT NULL)');
  await pool.query('INSERT INTO app_config (cle, valeur) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    ['session_secret', crypto.randomBytes(48).toString('hex')]);
  const { rows } = await pool.query("SELECT valeur FROM app_config WHERE cle = 'session_secret'");
  return rows[0].valeur;
}

function setupSession(secret) {
  app.use(session({
    store: new PgStore({ pool, tableName: 'session' }),
    secret,
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax', secure: 'auto', maxAge: 1000 * 60 * 60 * 24 * 7 },
  }));
}

function registerRoutes() {
// ---------- helpers ----------
const fmt = (n) => Number(n || 0).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const toNum = (v) => {
  if (v === undefined || v === null || v === '') return 0;
  return Number(String(v).replace(/\s/g, '').replace(',', '.'));
};

app.use(async (req, res, next) => {
  res.locals.user = req.session.user || null;
  res.locals.fmt = fmt;
  res.locals.PAIEMENTS = PAIEMENTS;
  res.locals.libPaiement = libPaiement;
  res.locals.LIVRAISONS = LIVRAISONS;
  res.locals.REGLEMENTS = REGLEMENTS;
  res.locals.flash = req.session.flash || null;
  delete req.session.flash;
  next();
});

// Libellé d'un moyen de paiement selon la société : « CB CIC LMF », « Virement / prélèvement CIC LMF »…
const COURT = { 'Simple and New': 'SAN', 'SCI E NIZARD': 'SCI' };
function libPaiement(p, entite) {
  if (!p) return '';
  if (!entite || ['Avance CC', 'Autre', 'Note de frais'].includes(p)) return p;
  return `${p} ${COURT[entite] || entite}`;
}
// Cours BCE d'une devise en euros à une date (api.frankfurter.app), gardé en mémoire.
const coursCache = new Map();
async function coursEnEuros(devise, date) {
  const cle = `${devise}|${date}`;
  if (coursCache.has(cle)) return coursCache.get(cle);
  try {
    const r = await fetch(`https://api.frankfurter.app/${date}?from=${devise}&to=EUR`, { signal: AbortSignal.timeout(5000) });
    const j = r.ok ? await r.json() : null;
    const c = j && j.rates && j.rates.EUR ? { cours: j.rates.EUR, date: j.date } : null;
    if (c) coursCache.set(cle, c);
    return c;
  } catch (e) { return null; }
}

async function moyensParEntite() {
  const { rows } = await pool.query('SELECT entite_id, paiement FROM moyens_entite WHERE actif');
  const m = {};
  for (const r of rows) (m[r.entite_id] = m[r.entite_id] || []).push(r.paiement);
  return m;
}

function flash(req, msg, type = 'ok') { req.session.flash = { msg, type }; }

// Profil relu à chaque requête : un changement de profil (ou une suppression) s'applique tout de suite.
async function requireAuth(req, res, next) {
  if (!req.session.user) return res.redirect('/login');
  const { rows } = await pool.query('SELECT is_admin FROM users WHERE id=$1', [req.session.user.id]);
  if (!rows[0]) { req.session.destroy(() => res.redirect('/login')); return; }
  req.session.user.is_admin = rows[0].is_admin;
  res.locals.user = req.session.user;
  next();
}
// Profil « admin » : tout. Profil « utilisateur » : pas de compte de résultat, ni d'utilisateurs, ni d'administration.
function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (!req.session.user.is_admin) return res.status(403).send('Accès réservé au profil admin');
    next();
  });
}

async function countUsers() {
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM users');
  return rows[0].n;
}

async function destinationsHors() { return (await pool.query('SELECT id, nom, email FROM destinations_hors ORDER BY ordre, id')).rows; }
async function refs() {
  const [e, c] = await Promise.all([
    pool.query('SELECT * FROM entites ORDER BY nom'),
    pool.query('SELECT * FROM categories ORDER BY nom'),
  ]);
  return { entites: e.rows, categories: c.rows, moyens: await moyensParEntite(), destinations: await destinationsHors() };
}

function buildFilters(q) {
  const where = [];
  const params = [];
  if (q.entite === 'inconnue') where.push('o.entite_id IS NULL');
  else if (q.entite) { params.push(Number(q.entite)); where.push(`o.entite_id = $${params.length}`); }
  if (q.annee) { params.push(Number(q.annee)); where.push(`EXTRACT(YEAR FROM o.date_op) = $${params.length}`); }
  if (q.mois) { params.push(Number(q.mois)); where.push(`EXTRACT(MONTH FROM o.date_op) = $${params.length}`); }
  if (q.type === 'recette' || q.type === 'depense') { params.push(q.type); where.push(`o.type = $${params.length}`); }
  if (q.categorie) { params.push(Number(q.categorie)); where.push(`o.categorie_id = $${params.length}`); }
  // Rapprochement : trouvée sur un relevé, pas encore trouvée (hors avance CC), ou payée en avance CC.
  // Une facture d'une note de frais remboursée compte comme rapprochée (via le virement de la note).
  // Avoir déduit d'une autre opération : rapproché quand celle-ci l'est.
  const rappro = '(EXISTS (SELECT 1 FROM lignes x WHERE x.operation_id = o.id) OR EXISTS (SELECT 1 FROM lignes x WHERE x.note_frais_id = o.note_frais_id) OR EXISTS (SELECT 1 FROM lignes x WHERE x.operation_id = o.compense_avec))';
  if (q.rappro === 'oui') where.push(rappro);
  // Facture dans une note de frais : elle se rapproche via la note (remboursement), pas directement avec le relevé.
  else if (q.rappro === 'non' || q.rappro === 'avenir') where.push(`NOT ${rappro} AND COALESCE(o.paiement, '') NOT LIKE 'Avance CC%' AND o.note_frais_id IS NULL`);
  else if (q.rappro === 'cc') where.push(`NOT ${rappro} AND o.paiement LIKE 'Avance CC%'`);
  if (q.conformite === 'a_completer') where.push(SQL_A_COMPLETER);
  if (q.q) { params.push(`%${q.q}%`); where.push(`(o.libelle ILIKE $${params.length} OR o.tiers ILIKE $${params.length} OR o.numero_facture ILIKE $${params.length}
    OR o.id::text = regexp_replace($${params.length}, '[^0-9]', '', 'g'))`); }
  return { sql: where.length ? 'WHERE ' + where.join(' AND ') : '', params };
}

const OPS_SELECT = `
  SELECT o.id, o.date_op, o.type, o.libelle, o.tiers, o.montant_ttc, o.tva, o.notes,
         o.justif_nom, o.justif_type, o.recu_type, o.invites, o.objet, o.type_document, o.reglement_saisi, o.perso, o.note_tampon, o.attente_complement, o.devise, o.montant_devise, o.traduction, o.investissement, o.amort_annees, to_char(o.amort_debut, 'YYYY-MM-DD') AS amort_debut, o.invest_a_confirmer, o.entite_id, o.categorie_id, o.paiement, o.carte, o.livraison, o.reglement, o.montant_debite, o.numero_facture, to_char(o.date_paiement, 'YYYY-MM-DD') AS date_paiement, o.recu_nom,
         e.nom AS entite, c.nom AS categorie, u.nom AS auteur,
         EXISTS (SELECT 1 FROM lignes x WHERE x.operation_id = o.id) AS rapprochee,
         o.compense_avec, EXISTS (SELECT 1 FROM lignes x WHERE x.operation_id = o.compense_avec) AS compense_rapprochee,
         o.note_frais_id, nf.beneficiaire AS ndf_benef, EXISTS (SELECT 1 FROM lignes x WHERE x.note_frais_id = o.note_frais_id) AS ndf_payee,
         -- Origine de l'opération (affichée dans la liste avec son explication).
         CASE WHEN o.facture_vente_id IS NOT NULL THEN 'vente'
              WHEN o.notes LIKE 'Écriture automatique%' THEN 'rien'
              WHEN o.justif_attendu THEN 'session_attente'
              WHEN o.notes LIKE 'Encaissement automatique%' THEN 'encaissement'
              ELSE COALESCE(
                (SELECT CASE WHEN lo.source = 'email' THEN 'email' WHEN lo.info = 'Dépôt groupé' THEN 'groupe'
                             WHEN lo.info = 'Session annuelle de téléchargement' THEN 'session' ELSE 'depot' END
                 FROM depots d JOIN lots lo ON lo.id = d.lot_id WHERE d.operation_id = o.id ORDER BY d.id LIMIT 1),
                CASE WHEN o.justif_data IS NULL AND EXISTS (SELECT 1 FROM lignes x WHERE x.operation_id = o.id AND x.libelle = o.libelle)
                     THEN 'ligne' END,
                'manuel') END AS origine
  FROM operations o
  LEFT JOIN notes_frais nf ON nf.id = o.note_frais_id
  LEFT JOIN entites e ON e.id = o.entite_id
  LEFT JOIN categories c ON c.id = o.categorie_id
  LEFT JOIN users u ON u.id = o.created_by`;

// ---------- setup & auth ----------
app.get('/setup', async (req, res) => {
  if (await countUsers() > 0) return res.redirect('/login');
  res.render('setup', { error: null });
});

app.post('/setup', async (req, res) => {
  if (await countUsers() > 0) return res.redirect('/login');
  const { nom, email, password } = req.body;
  if (!nom || !email || !password || password.length < 8) {
    return res.render('setup', { error: 'Tous les champs sont requis (mot de passe : 8 caractères minimum).' });
  }
  const hash = await bcrypt.hash(password, 12);
  const { rows } = await pool.query(
    'INSERT INTO users (nom, email, password_hash, is_admin) VALUES ($1, lower($2), $3, TRUE) RETURNING id, nom, email, is_admin',
    [nom, email, hash]);
  req.session.user = rows[0];
  res.redirect('/');
});

app.get('/login', async (req, res) => {
  if (await countUsers() === 0) return res.redirect('/setup');
  res.render('login', { error: null });
});

app.post('/login', async (req, res) => {
  const { email, password } = req.body;
  const { rows } = await pool.query('SELECT * FROM users WHERE email = lower($1)', [email || '']);
  const u = rows[0];
  if (!u || !u.password_hash || !(await bcrypt.compare(password || '', u.password_hash))) {
    return res.render('login', { error: 'Email ou mot de passe incorrect.' });
  }
  req.session.regenerate(() => {
    req.session.user = { id: u.id, nom: u.nom, email: u.email, is_admin: u.is_admin };
    res.redirect('/');
  });
});

app.post('/logout', (req, res) => req.session.destroy(() => res.redirect('/login')));

// ---------- opérations ----------
app.get('/', requireAuth, (req, res) => res.redirect('/operations'));

// Relevé : on extrait les lignes page par page (dans l'ordre, pour suivre les sections),
// on range le détail de carte d'un extrait de compte dans le compte « carte », puis on rapproche.
// Contrôle d'un relevé : solde de début + mouvements lus = solde de fin imprimé. Sinon, si une seule ligne
// lue avec le mauvais signe explique l'écart (débit lu en crédit ou l'inverse), elle est corrigée ;
// sinon l'écart est noté sur le relevé et signalé dans Relevés.
async function controlerSoldes(releveId) {
  const { rows } = await pool.query(`SELECT r.solde_debut, r.solde_fin, COALESCE(SUM(l.montant), 0) AS total
    FROM releves r LEFT JOIN lignes l ON l.releve_id = r.id WHERE r.id = $1 GROUP BY r.id`, [releveId]);
  const r = rows[0];
  if (!r || r.solde_debut === null || r.solde_fin === null) return null;
  let ecart = Math.round((Number(r.solde_fin) - Number(r.solde_debut) - Number(r.total)) * 100) / 100;
  if (Math.abs(ecart) >= 0.01) {
    const { rows: cands } = await pool.query('SELECT id FROM lignes WHERE releve_id=$1 AND ABS(-2 * montant - $2) < 0.01', [releveId, ecart]);
    if (cands.length === 1) {
      await pool.query('UPDATE lignes SET montant = -montant, signe_corrige = TRUE, operation_id = NULL WHERE id=$1', [cands[0].id]);
      console.log(`Relevé ${releveId} : signe de la ligne ${cands[0].id} corrigé (écart ${ecart} €)`);
      ecart = 0;
    }
  }
  await pool.query('UPDATE releves SET ecart_soldes=$1 WHERE id=$2', [Math.abs(ecart) >= 0.01 ? ecart : null, releveId]);
  return ecart;
}

// Lecture de toutes les pages (en mémoire). Une page en erreur est relue jusqu'à 3 fois.
async function lirePagesReleve(pages, info, cats, estCarte, relecture, lotId) {
  const res = [];
  const erreurs = [];
  let soldeDebut = null, soldeFin = null;
  let ctx = { ...info, sectionPrecedente: estCarte ? 'carte' : 'compte', carteNumero: null, relecture };
  for (const p of pages) {
    let lu = null, err = null;
    for (let essai = 0; essai < 3 && !lu; essai++) {
      try { lu = await extraireLignes(p.buf, p.type, ctx, cats); } catch (e) { err = e; }
    }
    if (!lu) { console.error(`Lot ${lotId} page ${p.page} :`, err && err.message); erreurs.push(`page ${p.page}`); }
    else {
      const duCompte = [], parCarte = {};
      for (const l of lu.lignes) {
        if (estCarte || l.section !== 'carte') { duCompte.push(l); continue; }
        const num = l.carte_numero || ctx.carteNumero || 'carte';
        (parCarte[num] = parCarte[num] || []).push(l);
        ctx.carteNumero = l.carte_numero || ctx.carteNumero;
      }
      res.push({ page: p.page, duCompte, parCarte });
      if (soldeDebut === null && lu.soldeDebut !== null) soldeDebut = lu.soldeDebut;
      if (lu.soldeFin !== null) soldeFin = lu.soldeFin;
      ctx = { ...ctx, sectionPrecedente: lu.finSection };
    }
    if (!relecture) await pool.query('UPDATE lots SET pages_traitees = pages_traitees + 1 WHERE id=$1', [lotId]);
  }
  return { res, erreurs, soldeDebut, soldeFin };
}

// Écart entre les soldes imprimés et les mouvements du compte lus (null si les soldes sont inconnus).
function ecartLecture(lecture, info) {
  const d = info.solde_debut ?? lecture.soldeDebut, f = info.solde_fin ?? lecture.soldeFin;
  if (d === null || d === undefined || f === null || f === undefined) return null;
  const total = lecture.res.reduce((t, p) => t + p.duCompte.reduce((u, l) => u + l.montant, 0), 0);
  return Math.round((f - d - total) * 100) / 100;
}

// Liens saisis à la main sur les lignes d'un relevé relu (rapprochements, lignes ignorées, intergroup…) :
// gardés avant la relecture et remis sur les mêmes lignes (même compte, date, montant) après.
async function sauverLiens(releveIds, lotId) {
  const { rows } = await pool.query(`SELECT compte_id, date_op::text AS date_op, montant, operation_id, ignoree, ecart_accepte, intergroup_refuse,
      note_frais_id, hors_destination FROM lignes WHERE releve_id = ANY($1)
      AND (operation_id IS NOT NULL OR ignoree OR ecart_accepte OR intergroup_refuse OR note_frais_id IS NOT NULL OR hors_destination IS NOT NULL)`, [releveIds]);
  if (rows.length) await pool.query('INSERT INTO app_config (cle, valeur) VALUES ($1,$2) ON CONFLICT (cle) DO UPDATE SET valeur=$2', [`liens_lot_${lotId}`, JSON.stringify(rows)]);
}
async function remettreLiens(lotId) {
  const { rows } = await pool.query('DELETE FROM app_config WHERE cle=$1 RETURNING valeur', [`liens_lot_${lotId}`]);
  if (!rows[0]) return;
  for (const l of JSON.parse(rows[0].valeur)) {
    try {
      await pool.query(`UPDATE lignes SET operation_id = COALESCE(operation_id, $4), ignoree = ignoree OR $5, ecart_accepte = ecart_accepte OR $6,
          intergroup_refuse = intergroup_refuse OR $7, intergroup = intergroup AND NOT $7, note_frais_id = COALESCE(note_frais_id, $8),
          hors_destination = COALESCE(hors_destination, $9)
        WHERE id = (SELECT x.id FROM lignes x JOIN releves r ON r.id = x.releve_id WHERE r.lot_id = $10 AND x.compte_id = $1 AND x.date_op = $2
          AND ABS(ABS(x.montant) - ABS($3)) < 0.01 AND x.operation_id IS NULL ORDER BY (x.montant = $3) DESC LIMIT 1)`,
        [l.compte_id, l.date_op, l.montant, l.operation_id, l.ignoree, l.ecart_accepte, l.intergroup_refuse, l.note_frais_id, l.hors_destination, lotId]);
    } catch (e) { console.error('Liens relecture :', e.message); } // opération déjà rapprochée ailleurs
  }
}

// Relit un relevé déjà chargé (nouveau lot) en gardant les liens saisis à la main.
async function relireReleve(releveId, userId) {
  const { rows } = await pool.query('SELECT lot_id, nom, mimetype, data FROM releves WHERE id=$1', [releveId]);
  const r = rows[0];
  if (!r) return null;
  const ids = r.lot_id ? (await pool.query('SELECT id FROM releves WHERE lot_id=$1', [r.lot_id])).rows.map((x) => x.id) : [releveId];
  const hash = crypto.createHash('sha256').update(r.data).digest('hex');
  if (r.lot_id) await pool.query('UPDATE lots SET hash=NULL WHERE id=$1', [r.lot_id]);
  // Le fichier est gardé sur le lot : la relecture reprend toute seule si l'application redémarre.
  const lot = await pool.query('INSERT INTO lots (nom, created_by, hash, data, mimetype) VALUES ($1,$2,$3,$4,$5) RETURNING id',
    [r.nom, userId, hash, r.data, r.mimetype]);
  await sauverLiens(ids, lot.rows[0].id);
  await pool.query('DELETE FROM releves WHERE id = ANY($1)', [ids]);
  mettreEnFile(lot.rows[0].id, { originalname: r.nom, mimetype: r.mimetype, buffer: r.data }, userId);
  return lot.rows[0].id;
}

async function traiterReleve(lotId, fichier, pages, info, cats, userId) {
  const { entites } = await refs();
  const ent = entites.find((e) => e.nom === info.societe_nom);
  const entiteId = ent ? ent.id : null;
  const compteId = await releves.trouverCompte(info, entiteId);
  const { rows: cpt } = await pool.query('SELECT nature FROM comptes WHERE id=$1', [compteId]);
  const estCarte = cpt[0].nature === 'carte';
  // Date d'arrêté du nom de fichier CIC (« … au 2026-11-02.pdf ») : fin de période si la lecture n'en donne pas de plus tardive.
  const arrete = (fichier.originalname.match(/au (\d{4}-\d{2}-\d{2})/) || [])[1];
  if (arrete && (!info.periode_fin || info.periode_fin < arrete)) info.periode_fin = arrete;

  // Lecture, contrôlée par les soldes : si solde de début + lignes ≠ solde de fin, ou si une page n'a pas pu être lue,
  // le relevé est relu (jusqu'à 2 fois) et la meilleure lecture est gardée.
  let lecture = await lirePagesReleve(pages, info, cats, estCarte, null, lotId);
  let ecart = ecartLecture(lecture, info);
  for (let essai = 0; essai < 2 && (lecture.erreurs.length || (ecart !== null && Math.abs(ecart) >= 0.01)); essai++) {
    const motif = lecture.erreurs.length ? `${lecture.erreurs.join(', ')} illisible(s)` : `écart de ${ecart} € entre les soldes et les lignes lues`;
    console.log(`Lot ${lotId} : relecture (${motif})`);
    const autre = await lirePagesReleve(pages, info, cats, estCarte, motif, lotId);
    const e2 = ecartLecture(autre, info);
    const score = (l, e) => l.erreurs.length * 1e9 + (e === null ? 0 : Math.abs(e));
    if (score(autre, e2) < score(lecture, ecart)) { lecture = autre; ecart = e2; }
  }
  if (info.solde_debut == null) info.solde_debut = lecture.soldeDebut;
  if (info.solde_fin == null) info.solde_fin = lecture.soldeFin;

  const nouveauReleve = async (cId, periode) => (await pool.query(
    `INSERT INTO releves (lot_id, compte_id, nom, mimetype, data, periode_debut, periode_fin, solde_debut, solde_fin)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [lotId, cId, fichier.originalname, fichier.mimetype, fichier.buffer,
      periode ? info.periode_debut || null : null, periode ? info.periode_fin || null : null,
      periode ? info.solde_debut ?? null : null, periode ? info.solde_fin ?? null : null])).rows[0].id;
  const releveId = await nouveauReleve(compteId, true);
  const relevesCarte = {}; // n° de carte → { releveId, compteId }
  for (const { page, duCompte, parCarte } of lecture.res) {
    await releves.insererLignes(releveId, compteId, page, duCompte);
    for (const [num, ls] of Object.entries(parCarte)) {
      if (!relevesCarte[num]) {
        const cId = await releves.trouverCompte(
          { banque: info.banque === 'AMEX' ? 'AMEX' : 'CIC', nature: 'releve_carte', numero: num === 'carte' ? null : num }, entiteId);
        relevesCarte[num] = { compteId: cId, releveId: await nouveauReleve(cId, false) };
      }
      await releves.insererLignes(relevesCarte[num].releveId, relevesCarte[num].compteId, page, ls);
    }
  }
  // Période des détails de carte = dates extrêmes de leurs lignes.
  for (const { releveId: rId } of Object.values(relevesCarte)) {
    await pool.query(`UPDATE releves r SET periode_debut = x.d1, periode_fin = x.d2
      FROM (SELECT MIN(date_op) d1, MAX(date_op) d2 FROM lignes WHERE releve_id = $1) x WHERE r.id = $1`, [rId]);
  }
  await remettreLiens(lotId);
  await controlerSoldes(releveId);
  await releves.rapprocher();
  const pb = [];
  if (lecture.erreurs.length) pb.push(`Lecture impossible : ${lecture.erreurs.join(', ')}`);
  if (ecart !== null && Math.abs(ecart) >= 0.01) pb.push(`Relevé peut-être incomplet : écart de ${ecart} € entre les soldes et les lignes lues`);
  else if (ecart === null && !estCarte) pb.push('Soldes non lus : impossible de vérifier que le relevé est complet');
  await pool.query("UPDATE lots SET statut='termine', erreur=$1 WHERE id=$2", [pb.length ? pb.join(' — ') : null, lotId]);
  fournisseurs.mettreAJour(); // en arrière-plan
}

// Traitement en arrière-plan d'un lot (évite la limite de 30 s des requêtes Heroku).
// Note de frais reconnue dans un dépôt : elle va dans les Notes de frais (aucune opération créée).
async function lotNoteFrais(lotId, fichier, userId) {
  const { id } = await creerNoteFrais(fichier, userId);
  await pool.query("UPDATE lots SET statut='termine', nature='note_frais', info=$2, pages_traitees=COALESCE(total_pages, 1) WHERE id=$1",
    [lotId, `Note de frais n° ${id}`]);
}

async function traiterLot(lotId, fichier, userId) {
  try {
    // Fichier Excel : seule une note de frais est attendue sous ce format.
    if (EXCEL.test(fichier.mimetype || '') || EXCEL.test(fichier.originalname || '')) {
      await pool.query("UPDATE lots SET total_pages=1, nature='note_frais' WHERE id=$1", [lotId]);
      return await lotNoteFrais(lotId, fichier, userId);
    }
    const { categories } = await refs();
    const cats = categories.map((c) => c.nom);
    let pages;
    if (fichier.mimetype === 'application/pdf') {
      pages = (await decouperPdf(fichier.buffer)).map((buf, i) => ({ buf, type: 'application/pdf', page: i + 1 }));
    } else {
      pages = [{ buf: fichier.buffer, type: fichier.mimetype, page: 1 }];
    }
    await pool.query('UPDATE lots SET total_pages=$1 WHERE id=$2', [pages.length, lotId]);

    // Relevé bancaire / de carte, ou tickets ? On regarde la première page.
    let info = { nature: 'tickets' };
    if (process.env.ANTHROPIC_API_KEY) {
      try { info = await classer(pages[0].buf, pages[0].type); } catch (e) { console.error(`Lot ${lotId} classement :`, e.message); }
    }
    await pool.query('UPDATE lots SET nature=$1 WHERE id=$2', [info.nature, lotId]);
    if (info.nature === 'note_frais') return await lotNoteFrais(lotId, fichier, userId);
    if (info.nature !== 'tickets') return await traiterReleve(lotId, fichier, pages, info, cats, userId);

    const base = fichier.originalname.replace(/\.[^.]+$/, '');
    const ext = fichier.mimetype === 'application/pdf' ? '.pdf' : (fichier.originalname.match(/\.[^.]+$/) || ['.jpg'])[0];
    // Pages d'une même pièce (facture sur plusieurs pages, page de détail…) : regroupées et lues ensemble, et le
    // justificatif garde toutes ses pages.
    if (pages.length > 1 && process.env.ANTHROPIC_API_KEY) {
      let groupes = pages.map((p) => [p.page]);
      try { groupes = await regrouperPages(fichier.buffer, pages.length); } catch (e) { console.error(`Lot ${lotId} regroupement :`, e.message); }
      if (groupes.length < pages.length) {
        const nouv = [];
        for (const g of groupes) {
          nouv.push(g.length === 1 ? pages[g[0] - 1]
            : { buf: await extrairePages(fichier.buffer, g.map((n) => n - 1)), type: 'application/pdf', page: g[0], dernier: g[g.length - 1] });
        }
        pages = nouv;
        await pool.query('UPDATE lots SET total_pages=$1 WHERE id=$2', [pages.length, lotId]);
      }
    }
    let suivant = 0;
    async function travailleur() {
      while (suivant < pages.length) {
        const p = pages[suivant++];
        const nom = pages.length > 1 ? `${base} - page${p.dernier ? `s ${p.page}-${p.dernier}` : ` ${p.page}`}${ext}` : fichier.originalname;
        try {
          const docs = process.env.ANTHROPIC_API_KEY ? await analyser(p.buf, p.type, cats) : [{}];
          for (let k = 0; k < docs.length; k++) {
            await pool.query(
              `INSERT INTO depots (lot_id, page, ordre, nom, mimetype, data, resultat, created_by)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [lotId, p.page, k, nom, p.type, p.buf, docs[k], userId]);
          }
        } catch (e) {
          console.error(`Lot ${lotId} page ${p.page} :`, e.message);
          await pool.query(
            `INSERT INTO depots (lot_id, page, ordre, nom, mimetype, data, erreur, created_by)
             VALUES ($1,$2,0,$3,$4,$5,$6,$7)`, [lotId, p.page, nom, p.type, p.buf, e.message, userId]);
        }
        await pool.query('UPDATE lots SET pages_traitees = pages_traitees + 1 WHERE id=$1', [lotId]);
      }
    }
    await Promise.all([travailleur(), travailleur(), travailleur()]);
    await pool.query("UPDATE lots SET statut='termine' WHERE id=$1", [lotId]);
  } catch (e) {
    console.error(`Lot ${lotId} échoué :`, e);
    await pool.query("UPDATE lots SET statut='erreur', erreur=$1 WHERE id=$2", [e.message, lotId]);
  }
}

// File d'attente : les fichiers déposés sont traités l'un après l'autre en arrière-plan.
let fileAttente = Promise.resolve();
function mettreEnFile(lotId, f, userId) {
  fileAttente = fileAttente.then(() => traiterLot(lotId, f, userId)).catch((e) => console.error('File :', e))
    .then(() => creerOperationsAuto(lotId)).catch((e) => console.error('Auto :', e))
    .then(() => traiterFacturettes()).catch((e) => console.error('Facturettes :', e))
    .then(() => pool.query('UPDATE lots SET data=NULL WHERE id=$1', [lotId]).catch(() => {}));
}

// Factures reçues par e-mail : l'opération est créée sans validation. Société et paiement inconnus
// sont déterminés au rapprochement bancaire. Les doublons probables restent à valider.
// ---------- reçus de paiement ----------
// Facture déjà saisie que ce reçu règle : même n° de facture, sinon même fournisseur + montant + date proche.
async function factureDuRecu(r, sauf = null) {
  if (r.numero_facture) {
    const { rows } = await pool.query(
      "SELECT id FROM operations WHERE regexp_replace(lower(numero_facture), '[^a-z0-9]', '', 'g') = regexp_replace(lower($1), '[^a-z0-9]', '', 'g') AND id <> COALESCE($2, 0) AND COALESCE(type_document, '') <> 'facturette' ORDER BY id DESC LIMIT 1",
      [r.numero_facture, sauf]);
    if (rows[0]) return rows[0].id;
  }
  const paye = r.montant_paye || r.montant_ttc;
  if (!paye) return null;
  const { rows } = await pool.query(`
    SELECT o.id, o.tiers, o.date_op, f.cle FROM operations o LEFT JOIN fournisseurs f ON f.id = o.fournisseur_id
    WHERE o.type = 'depense' AND o.recu_nom IS NULL AND o.id <> COALESCE($4, 0) AND COALESCE(o.type_document, '') <> 'facturette'
      AND (ABS(o.montant_ttc - $1) < 0.01 OR ABS(COALESCE(o.montant_debite, -1) - $1) < 0.01 OR ABS(o.montant_ttc - $2) < 0.01)
      AND ($3::date IS NULL OR ABS(o.date_op - $3::date) <= 60)
    ORDER BY ABS(o.date_op - COALESCE($3::date, o.date_op)), o.id DESC`, [paye, r.montant_ttc || paye, r.date || null, sauf]);
  const k = fournisseurs.cle(r.fournisseur || '');
  const memes = rows.filter((o) => k && (o.cle === k || fournisseurs.cle(o.tiers || '') === k));
  if (memes.length) return memes[0].id;
  // Facturette CB : le nom du commerçant diffère souvent ; une seule opération du même montant à 3 jours près suffit.
  if (r.type_document === 'facturette' && r.date) {
    const proches = rows.filter((o) => o.date_op && Math.abs(new Date(o.date_op) - new Date(r.date)) <= 3 * 864e5);
    if (proches.length === 1) return proches[0].id;
  }
  return null;
}

// Facturette CB : jamais une opération. Rattachée comme reçu à l'opération correspondante,
// sinon mise en attente (statut 'facturette') et retentée à chaque nouvelle opération.
// Même n° de ticket que l'opération trouvée : c'est le même ticket scanné deux fois, pas un reçu.
const normNum = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
async function memeTicket(opId, r) {
  if (!normNum(r.numero_facture)) return false;
  const { rows } = await pool.query('SELECT numero_facture FROM operations WHERE id=$1', [opId]);
  return !!rows[0] && normNum(rows[0].numero_facture) === normNum(r.numero_facture);
}
let facturettesEnCours = false;
async function traiterFacturettes() {
  if (facturettesEnCours) return; facturettesEnCours = true;
  try {
    const { rows } = await pool.query(`SELECT id, nom, mimetype, data, resultat FROM depots
      WHERE statut IN ('a_valider', 'facturette') AND erreur IS NULL AND resultat->>'type_document' = 'facturette' ORDER BY id`);
    for (const d of rows) {
      const opId = await factureDuRecu(d.resultat);
      if (opId && await memeTicket(opId, d.resultat)) {
        await pool.query("UPDATE depots SET statut='ignore', operation_id=NULL WHERE id=$1", [d.id]);
      } else if (opId) {
        await rattacherRecu(opId, d.resultat, { nom: d.nom, mimetype: d.mimetype, data: d.data });
        await pool.query("UPDATE depots SET statut='enregistre', operation_id=$2 WHERE id=$1", [d.id, opId]);
      } else await pool.query("UPDATE depots SET statut='facturette', operation_id=NULL WHERE id=$1", [d.id]);
    }
  } finally { facturettesEnCours = false; }
}

// Nettoyage unique : les facturettes déjà enregistrées comme opérations sont rattachées ou mises en attente.
async function nettoyerFacturettes() {
  const { rows } = await pool.query(`SELECT o.id, o.montant_ttc, to_char(o.date_op, 'YYYY-MM-DD') AS date, o.tiers, o.paiement, o.carte,
      o.justif_nom, o.justif_type, o.justif_data, d.id AS depot_id, d.resultat
    FROM operations o LEFT JOIN LATERAL (SELECT id, resultat FROM depots WHERE operation_id = o.id ORDER BY id DESC LIMIT 1) d ON TRUE
    WHERE o.type = 'depense' AND (o.type_document = 'facturette' OR d.resultat->>'type_document' = 'facturette')`);
  let rattachees = 0, attente = 0;
  for (const o of rows) {
    const r = o.resultat || { type_document: 'facturette', montant_ttc: Number(o.montant_ttc), date: o.date, fournisseur: o.tiers, carte: o.carte };
    const cible = await factureDuRecu(r, o.id);
    if (cible && await memeTicket(cible, r)) {
      // Doublon du ticket déjà enregistré : supprimé sans rattacher.
      if (o.depot_id) await pool.query("UPDATE depots SET statut='ignore', operation_id=NULL WHERE id=$1", [o.depot_id]);
      await pool.query('DELETE FROM operations WHERE id=$1', [o.id]);
      continue;
    }
    if (cible && o.justif_data) await rattacherRecu(cible, r, { nom: o.justif_nom, mimetype: o.justif_type, data: o.justif_data });
    if (o.depot_id) await pool.query('UPDATE depots SET statut=$2, operation_id=$3 WHERE id=$1', [o.depot_id, cible ? 'enregistre' : 'facturette', cible || null]);
    // Sans dépôt d'origine, le fichier est conservé dans un dépôt en attente.
    else if (!cible && o.justif_data) await pool.query(`INSERT INTO depots (nom, mimetype, data, resultat, statut) VALUES ($1,$2,$3,$4,'facturette')`,
      [o.justif_nom, o.justif_type, o.justif_data, r]);
    await pool.query('DELETE FROM operations WHERE id=$1', [o.id]);
    if (cible) rattachees++; else attente++;
  }
  console.log(`Facturettes : ${rattachees} rattachées, ${attente} en attente`);
  await releves.rapprocher();
}

// Rattache un reçu à sa facture : date et moyen de paiement, carte, montant débité, reçu joint.
async function rattacherRecu(opId, r, fichier) {
  const paye = r.montant_paye || r.montant_ttc;
  await pool.query(`UPDATE operations SET
      date_paiement = COALESCE($1::date, date_paiement),
      paiement = COALESCE($2, paiement), carte = COALESCE($3, carte),
      montant_debite = CASE WHEN $4::numeric IS NOT NULL AND ABS(montant_ttc - $4::numeric) > 0.01 THEN $4::numeric ELSE montant_debite END,
      reglement = COALESCE(reglement, 'Réglé'),
      recu_nom = COALESCE($5, recu_nom), recu_type = COALESCE($6, recu_type), recu_data = COALESCE($7, recu_data),
      updated_at = NOW()
    WHERE id = $8`,
  [r.date || null, await releves.paiementDepuisDocument(r), r.carte || null, paye || null,
    fichier ? fichier.nom : null, fichier ? fichier.mimetype : null, fichier ? fichier.data : null, opId]);
  await releves.rapprocher();
}

// Opération enregistrée à partir d'une confirmation de commande / d'un devis, que cette facture remplace :
// même fournisseur, même montant, à 60 jours près.
async function operationDeConfirmation(r) {
  if (!r.montant_ttc) return null;
  const { rows } = await pool.query(`SELECT o.id, o.tiers, f.cle FROM operations o LEFT JOIN fournisseurs f ON f.id = o.fournisseur_id
    WHERE o.type_document = 'confirmation' AND ABS(o.montant_ttc - $1) < 0.01 AND ($2::date IS NULL OR ABS(o.date_op - $2::date) <= 60)
    ORDER BY o.id DESC`, [r.montant_ttc, r.date || null]);
  const k = fournisseurs.cle(r.fournisseur || '');
  const o = rows.find((x) => k && (x.cle === k || fournisseurs.cle(x.tiers || '') === k));
  return o ? o.id : null;
}
// Le document du dépôt devient le justificatif de l'opération (la facture à la place de la confirmation).
async function remplacerJustificatif(opId, d, r) {
  await pool.query(`UPDATE operations SET justif_nom=$1, justif_type=$2, justif_data=$3, justif_orig=NULL, traduction=NULL,
      numero_facture=COALESCE($4, numero_facture), date_op=COALESCE($5::date, date_op), tva=COALESCE($6, tva),
      type_document=COALESCE($7, 'facture'), doc_a_societe=$8, doc_a_paiement=$9, updated_at=NOW() WHERE id=$10`,
  [d.nom, d.mimetype, d.data, r.numero_facture || null, r.date || null, r.tva ?? null, r.type_document === 'confirmation' ? 'facture' : r.type_document || null,
    !!r.societe, !!(r.paiement || r.carte), opId]);
  await pool.query("UPDATE depots SET statut='enregistre', operation_id=$2 WHERE id=$1", [d.id, opId]);
  await tamponner(opId, libPaiement);
}

async function creerOperationsAuto(lotId) {
  const { rows: l } = await pool.query('SELECT auto, info, created_by FROM lots WHERE id=$1', [lotId]);
  if (!l[0] || !l[0].auto) return;
  const { entites, categories } = await refs();
  const { rows: deps } = await pool.query(
    "SELECT id, nom, mimetype, data, resultat FROM depots WHERE lot_id=$1 AND statut='a_valider' AND erreur IS NULL ORDER BY page, ordre", [lotId]);
  let crees = 0;
  // Autres documents du même e-mail (facture + reçu d'un même paiement).
  const { rows: frere } = await pool.query(
    `SELECT d.id, d.statut, d.operation_id, d.resultat FROM depots d JOIN emails_recus m ON d.lot_id = ANY(m.lot_ids)
     WHERE $1 = ANY(m.lot_ids) AND d.lot_id <> $1`, [lotId]);
  const memeFourn = (a, b) => fournisseurs.cle(a.fournisseur || '') === fournisseurs.cle(b.fournisseur || '')
    || (a.numero_facture && a.numero_facture === b.numero_facture);
  for (const d of deps) {
    const r = d.resultat || {};
    if (!r.montant_ttc || !r.date) continue;
    // Un reçu accompagné de sa facture dans le même e-mail : on ne garde que la facture.
    const facture = r.type_document === 'recu' && frere.find((f) => f.resultat && f.resultat.type_document === 'facture' && memeFourn(f.resultat, r));
    if (facture) {
      await pool.query("UPDATE depots SET statut='ignore' WHERE id=$1", [d.id]);
      // Montant réellement débité (après crédit) : utile au rapprochement bancaire.
      const paye = r.montant_paye || r.montant_ttc;
      if (facture.operation_id && paye) {
        await pool.query('UPDATE operations SET montant_debite=$1 WHERE id=$2 AND ABS(montant_ttc - $1) > 0.01', [paye, facture.operation_id]);
      }
      // Le moyen et la date de paiement ne sont souvent indiqués que sur le reçu : on les reporte sur la facture.
      if (facture.operation_id) await rattacherRecu(facture.operation_id, r, { nom: d.nom, mimetype: d.mimetype, data: d.data });
      continue;
    }
    // SELARL Nizard Soussan : pièce du Cabinet, listée dans l'onglet Cabinet sans opération.
    if (r.cabinet && r.sens !== 'vente') { await pool.query("UPDATE depots SET statut='cabinet' WHERE id=$1 AND statut='a_valider'", [d.id]); continue; }
    // Au nom d'Emmanuel Nizard sans mention manuscrite de société : peut être perso, on demande.
    if (r.au_nom_personne && r.sens !== 'vente' && !r.mentions_manuscrites) continue;
    // Opération créée en attente du justificatif (session annuelle) : on la complète au lieu d'en créer une autre.
    const attendu = await releves.completerAttendu(r, { nom: d.nom, mimetype: d.mimetype, data: d.data });
    if (attendu) {
      await pool.query("UPDATE depots SET statut='enregistre', operation_id=$2 WHERE id=$1", [d.id, attendu]);
      crees++;
      continue;
    }
    const preuvePaiement = r.type_document === 'recu' || r.type_document === 'facturette';
    // Deuxième reçu identique dans le même e-mail : ignoré.
    if (preuvePaiement && frere.some((f) => f.operation_id && f.resultat && ['recu', 'facturette'].includes(f.resultat.type_document) && memeFourn(f.resultat, r))) {
      await pool.query("UPDATE depots SET statut='ignore' WHERE id=$1", [d.id]);
      continue;
    }
    if (r.type_document === 'facturette') continue; // traitée par traiterFacturettes
    // Confirmation de commande, devis, bon de livraison : pas une facture, rien n'est enregistré.
    if (r.type_document === 'confirmation') { await pool.query("UPDATE depots SET statut='ignore' WHERE id=$1", [d.id]); continue; }
    // Facture d'une commande enregistrée à partir de sa confirmation : la facture remplace le justificatif.
    if (r.type_document === 'facture' && !vente) {
      const opConf = await operationDeConfirmation(r);
      if (opConf) {
        await remplacerJustificatif(opConf, d, r);
        crees++;
        continue;
      }
    }
    if (preuvePaiement) {
      const opFact = await factureDuRecu(r);
      if (opFact) {
        await rattacherRecu(opFact, r, { nom: d.nom, mimetype: d.mimetype, data: d.data });
        await pool.query("UPDATE depots SET statut='enregistre', operation_id=$2 WHERE id=$1", [d.id, opFact]);
        crees++;
        continue;
      }
    }
    if (r.type_document === 'facture') {
      const recu = frere.find((f) => f.operation_id && f.resultat && f.resultat.type_document === 'recu' && memeFourn(f.resultat, r));
      if (recu) {
        // Le reçu a été enregistré avant la facture : l'opération reprend les données et le justificatif de la facture.
        await pool.query(`UPDATE operations SET montant_debite = CASE WHEN ABS(montant_ttc - $1) > 0.01 THEN montant_ttc ELSE montant_debite END,
          montant_ttc=$1, tva=$2, date_op=$3, justif_nom=$4, justif_type=$5, justif_data=$6, updated_at=NOW()
          WHERE id=$7`, [r.montant_ttc, r.tva || 0, r.date, d.nom, d.mimetype, d.data, recu.operation_id]);
        await pool.query("UPDATE depots SET statut='ignore', operation_id=NULL WHERE id=$1", [recu.id]);
        await pool.query("UPDATE depots SET statut='enregistre', operation_id=$2 WHERE id=$1", [d.id, recu.operation_id]);
        crees++;
        continue;
      }
    }
    const { rows: dbl } = await pool.query(`
      SELECT EXISTS (SELECT 1 FROM depots d2 JOIN emails_recus m ON d2.lot_id = ANY(m.lot_ids) AND $3 = ANY(m.lot_ids)
                     WHERE d2.operation_id = o.id) AS meme_email
      FROM operations o WHERE o.montant_ttc=$1 AND o.date_op=$2 LIMIT 1`, [r.montant_ttc, r.date, lotId]);
    if (dbl[0]) {
      // Facture + reçu du même paiement dans le même e-mail : le second document est simplement ignoré.
      if (dbl[0].meme_email) await pool.query("UPDATE depots SET statut='ignore' WHERE id=$1", [d.id]);
      continue;
    }
    // Facture de vente déjà enregistrée (même société, même numéro, autre version du document) : reste à valider.
    if (r.sens === 'vente' && r.numero_facture) {
      const { rows: memeNum } = await pool.query(`SELECT 1 FROM operations o JOIN entites e ON e.id = o.entite_id
        WHERE o.type = 'recette' AND e.nom = $1 AND lower(o.numero_facture) = lower($2) LIMIT 1`, [r.societe_nom, r.numero_facture]);
      if (memeNum[0]) continue;
    }
    if (!r.societe_nom) r.societe_nom = await releves.societeDepuisCarte(r);
  const ent = entites.find((e) => e.nom === r.societe_nom);
    // Facture de vente émise par l'une de nos sociétés : recette « Ventes / honoraires », non réglée jusqu'au rapprochement.
    const vente = r.sens === 'vente';
    const cat = categories.find((c) => c.nom === (vente && !/ventes|loyers per/i.test(r.categorie || '') ? 'Ventes / honoraires' : r.categorie));
    const { rows: ins } = await pool.query(
      `INSERT INTO operations (entite_id, date_op, type, categorie_id, libelle, tiers, montant_ttc, tva, notes, paiement, carte,
         justif_nom, justif_type, justif_data, created_by, montant_debite, numero_facture, date_paiement, reglement)
       VALUES ($1,$2,$18,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$19) RETURNING id`,
      [ent ? ent.id : null, r.date, cat ? cat.id : null, r.libelle || `Facture ${r.fournisseur || ''}`.trim(), r.fournisseur || null,
        r.montant_ttc, r.tva || 0,
        l[0].info + (r.montant_paye && Math.abs(r.montant_paye - r.montant_ttc) > 0.01 ? ` — montant débité : ${r.montant_paye} € (crédit ou avoir appliqué)` : ''),
        await releves.paiementDepuisDocument(r), r.carte || null,
        d.nom, d.mimetype, d.data, l[0].created_by,
        r.montant_paye && Math.abs(r.montant_paye - r.montant_ttc) > 0.01 ? r.montant_paye : null,
        r.numero_facture || null, ['recu', 'facturette', 'ticket'].includes(r.type_document) ? r.date : null,
        vente ? 'recette' : 'depense', vente ? 'Non réglé' : ['recu', 'facturette', 'ticket'].includes(r.type_document) ? 'Réglé' : null]);
    if (!vente) await fournisseurs.lierOperation(ins[0].id, r.fournisseur);
    if (!vente && r.type_document === 'ticket') await pool.query("UPDATE operations SET livraison='Livré' WHERE id=$1", [ins[0].id]);
    await pool.query(`UPDATE operations SET doc_a_societe=$1, doc_a_paiement=$2, type_document=$4, invites=$5, objet=$6, doc_a_invites=$7
      WHERE id=$3`, [!!r.societe, !!(r.paiement || r.carte), ins[0].id, r.type_document || null, r.invites || null, r.objet || null, !!r.invites]);
    await pool.query("UPDATE depots SET statut='enregistre', operation_id=$2 WHERE id=$1", [d.id, ins[0].id]);
    crees++;
  }
  if (crees) {
    await releves.rapprocher();
    fournisseurs.mettreAJour();
  }
  // Fournisseurs dont les factures arrivent par e-mail : marqués « Automatisé ».
  await pool.query(`UPDATE fournisseurs f SET automatise = TRUE
    FROM depots d JOIN operations o ON o.id = d.operation_id
    WHERE d.lot_id = $1 AND o.fournisseur_id = f.id AND NOT f.automatise`, [lotId]);
  // Statut de l'e-mail d'origine, sur l'ensemble de ses pièces jointes.
  await pool.query(`UPDATE emails_recus m SET statut = CASE
      WHEN EXISTS (SELECT 1 FROM lots l WHERE l.id = ANY(m.lot_ids) AND l.statut = 'en_cours') THEN 'en_cours'
      WHEN EXISTS (SELECT 1 FROM depots d WHERE d.lot_id = ANY(m.lot_ids) AND d.statut = 'a_valider') THEN 'a_valider'
      WHEN EXISTS (SELECT 1 FROM depots d WHERE d.lot_id = ANY(m.lot_ids) AND d.statut = 'enregistre') THEN 'traite'
      ELSE 'pas_facture' END
    WHERE $1 = ANY(m.lot_ids) AND m.statut IN ('en_cours','a_valider','traite','pas_facture')`, [lotId]);
}

app.post('/depot', requireAuth, upload.array('fichier', 50), async (req, res) => {
  const fichiers = req.files || [];
  if (!fichiers.length) { flash(req, 'Aucun fichier reçu.', 'err'); return res.redirect('/operations'); }
  // Nom sans extension reconnue (ex. « Facture Amazon 27.05 - 30.49 ») : le type est déduit du contenu du fichier.
  for (const f of fichiers) {
    if (/^image\/|^application\/pdf$/.test(f.mimetype)) continue;
    const b = f.buffer;
    if (b.subarray(0, 5).toString('latin1') === '%PDF-') f.mimetype = 'application/pdf';
    else if (b[0] === 0xff && b[1] === 0xd8) f.mimetype = 'image/jpeg';
    else if (b.subarray(0, 4).toString('hex') === '89504e47') f.mimetype = 'image/png';
    else if (b.subarray(4, 12).toString('latin1').startsWith('ftyphei')) f.mimetype = 'image/heic';
  }
  for (const f of fichiers) if (EXCEL.test(f.originalname)) f.mimetype = /\.xls$/i.test(f.originalname) ? 'application/vnd.ms-excel' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const refuses = fichiers.filter((f) => !/^image\/|^application\/pdf$/.test(f.mimetype) && !EXCEL.test(f.mimetype));
  const ids = [];
  const dejaMis = [], deja = [];
  const vus = new Set();
  for (const f of fichiers.filter((x) => !refuses.includes(x))) {
    const hash = crypto.createHash('sha256').update(f.buffer).digest('hex');
    if (vus.has(hash)) { dejaMis.push(`${f.originalname} (en double dans ce dépôt)`); deja.push({ nom: f.originalname, info: 'en double dans ce même dépôt' }); continue; }
    vus.add(hash);
    const { rows: ex } = await pool.query(`
      SELECT l.id, l.nom, l.created_at, l.statut,
        EXISTS (SELECT 1 FROM depots d WHERE d.lot_id = l.id AND d.statut = 'enregistre')
          OR EXISTS (SELECT 1 FROM releves r WHERE r.lot_id = l.id) AS enregistre,
        EXISTS (SELECT 1 FROM depots d WHERE d.lot_id = l.id AND d.statut = 'a_valider') AS a_valider
      FROM lots l WHERE l.hash=$1 AND l.statut NOT IN ('erreur','interrompu') ORDER BY l.id DESC LIMIT 1`, [hash]);
    // Même fichier pas encore validé (ou en cours de lecture) : on rouvre sa fenêtre au lieu de le refuser.
    if (ex[0] && !ex[0].enregistre && (ex[0].a_valider || ex[0].statut === 'en_cours')) { ids.push(ex[0].id); continue; }
    // Déposé mais jamais enregistré (tout ignoré) : on le relit.
    if (ex[0] && !ex[0].enregistre) { await pool.query('UPDATE lots SET hash=NULL WHERE id=$1', [ex[0].id]); ex.length = 0; }
    if (ex[0]) {
      const quand = ex[0].created_at.toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Paris' });
      dejaMis.push(`${f.originalname} (déjà déposé le ${quand}${ex[0].nom !== f.originalname ? ` sous le nom ${ex[0].nom}` : ''})`);
      const { rows: op } = await pool.query('SELECT operation_id FROM depots WHERE lot_id=$1 AND operation_id IS NOT NULL ORDER BY page LIMIT 1', [ex[0].id]);
      deja.push({ nom: f.originalname, info: `déjà déposé le ${quand}${ex[0].nom !== f.originalname ? ` sous le nom ${ex[0].nom}` : ''}`,
        href: op[0] ? `/operations/${op[0].operation_id}/edit` : `/lot/${ex[0].id}?liste=1`, lien: op[0] ? 'Voir l\'opération' : 'Voir le dépôt' });
      // Trace dans la page Dépôts.
      await pool.query("INSERT INTO lots (nom, created_by, statut, info, erreur) VALUES ($1,$2,'deja',$3,$4)",
        [f.originalname, req.session.user.id, `Déjà déposé le ${quand}${ex[0].nom !== f.originalname ? ` sous le nom ${ex[0].nom}` : ''}`, String(ex[0].id)]);
      continue;
    }
    // Session annuelle ou dépôt de plusieurs fichiers : documents lus l'un après l'autre (file d'attente), enregistrés et
    // rapprochés automatiquement, sans fenêtre de validation ; seuls les cas douteux restent à valider.
    const auto = req.body.session === '1' || req.body.groupe === '1';
    const info = req.body.session === '1' ? 'Session annuelle de téléchargement' : auto ? 'Dépôt groupé' : null;
    const { rows } = await pool.query('INSERT INTO lots (nom, created_by, hash, data, mimetype, auto, info) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
      [f.originalname, req.session.user.id, hash, f.buffer, f.mimetype, auto, info]);
    ids.push(rows[0].id);
    mettreEnFile(rows[0].id, f, req.session.user.id);
  }
  const msgs = [];
  if (dejaMis.length && !(req.get('Accept') || '').includes('application/json')) msgs.push(`Déjà mis, non retraité : ${dejaMis.join(' ; ')}.`);
  if (refuses.length) msgs.push(`Format non pris en charge (PDF ou photo) : ${refuses.map((f) => f.originalname).join(', ')}.`);
  // Appel depuis la zone de dépôt : on renvoie les lots, la fenêtre s'ouvre côté navigateur.
  if (req.body.session === '1') {
    flash(req, `${ids.length} justificatif(s) reçu(s) : lecture et rattachement en cours.${msgs.length ? ' ' + msgs.join(' ') : ''}`);
    return res.redirect(`/session-annuelle/${Number(req.body.fournisseur) || ''}`);
  }
  if ((req.get('Accept') || '').includes('application/json')) return res.json({ lots: ids, message: msgs.join(' '), deja });
  if (msgs.length) flash(req, msgs.join(' '), 'err');
  res.redirect(ids.length ? `/lot/${ids[0]}` : '/operations');
});

// ---------- page Dépôts : tout ce qui a été déposé, ce qui est en cours, ce qui bloque ----------
const SOURCE_LOT = (l) => l.source === 'email' ? 'Boîte factures' : l.info === 'Session annuelle de téléchargement' ? 'Session annuelle'
  : l.info === 'Dépôt groupé' ? 'Dépôt groupé' : 'Dépôt';
app.get('/depots', requireAuth, async (req, res) => {
  const { rows: lots } = await pool.query(`SELECT l.id, l.nom, l.statut, l.info, l.source, l.nature, l.erreur, l.total_pages, l.pages_traitees,
      l.created_at, (l.data IS NOT NULL) AS a_fichier,
      (SELECT COUNT(*)::int FROM releves r WHERE r.lot_id = l.id) AS nb_releves,
      (SELECT COUNT(*)::int FROM lignes g JOIN releves r ON r.id = g.releve_id WHERE r.lot_id = l.id) AS nb_lignes
    FROM lots l WHERE l.created_at > NOW() - INTERVAL '60 days' ORDER BY l.id DESC LIMIT 400`);
  const ids = lots.map((l) => l.id);
  const { rows: deps } = ids.length ? await pool.query(`SELECT d.id, d.lot_id, d.page, d.ordre, d.statut, d.erreur, d.operation_id,
      d.resultat->>'fournisseur' AS fournisseur, d.resultat->>'montant_ttc' AS montant, d.resultat->>'date' AS date,
      d.resultat->>'type_document' AS type_doc, d.resultat->>'societe' AS societe,
      COALESCE((d.resultat->>'au_nom_personne')::boolean, FALSE) AS perso_q,
      (SELECT o.id FROM operations o WHERE o.montant_ttc = NULLIF(d.resultat->>'montant_ttc', '')::numeric
         AND o.date_op = NULLIF(d.resultat->>'date', '')::date AND o.id IS DISTINCT FROM d.operation_id LIMIT 1) AS doublon
    FROM depots d WHERE d.lot_id = ANY($1) ORDER BY d.lot_id DESC, d.page, d.ordre`, [ids]) : { rows: [] };
  const fmtQ = (d) => new Date(d).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Paris' });
  const eur = (m) => m ? `${Number(m).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €` : '';
  const dfr = (d) => d ? d.split('-').reverse().join('/') : '';
  const lignes = [];
  const enCours = lots.filter((l) => l.statut === 'en_cours').sort((a, b) => a.id - b.id);
  const actif = enCours.find((l) => l.pages_traitees > 0 || l.total_pages) || enCours[0] || null;
  for (const l of lots) {
    const base = { lot: l.id, source: SOURCE_LOT(l), quand: fmtQ(l.created_at), ts: l.created_at };
    if (l.statut === 'deja') { lignes.push({ ...base, k: 'deja', fichier: l.nom, lu: '', pourquoi: l.info, action: 'Voir le premier dépôt', href: `/lot/${l.erreur}?liste=1` }); continue; }
    if (l.statut === 'en_cours' && l !== actif) { lignes.push({ ...base, k: 'file', fichier: l.nom, lu: '', pourquoi: 'Attend la fin du fichier précédent.' }); continue; }
    if (['erreur', 'interrompu'].includes(l.statut)) {
      lignes.push({ ...base, k: 'bloque', fichier: l.nom, lu: '', pourquoi: l.statut === 'interrompu' ? 'Lecture interrompue (redémarrage du serveur).' : `Lecture impossible : ${l.erreur || 'erreur inconnue'}.`,
        action: l.a_fichier ? 'Relancer' : 'Redéposer le fichier', relancer: l.a_fichier ? l.id : null });
      continue;
    }
    if (l.nb_releves) { lignes.push({ ...base, k: 'ok', fichier: l.nom, lu: `Relevé bancaire · ${l.nb_lignes} lignes`, pourquoi: '', action: 'Voir le relevé', href: '/rapprochement' }); continue; }
    if (l.nature === 'note_frais' && /^Note de frais n° \d+/.test(l.info || '')) {
      lignes.push({ ...base, k: 'ok', fichier: l.nom, lu: l.info, pourquoi: 'Rangée dans les notes de frais.', action: 'Voir la note', href: `/notes-frais/${l.info.match(/\d+/)[0]}` }); continue;
    }
    const ds = deps.filter((d) => d.lot_id === l.id);
    const plusieurs = ds.length > 1 || (l.total_pages || 0) > 1;
    for (const d of ds) {
      const f = `${l.nom}${plusieurs ? ` — p. ${d.page}` : ''}`;
      const lu = d.erreur ? '' : [d.fournisseur, eur(d.montant)].filter(Boolean).join(' · ') || 'rien de lisible';
      const r = { ...base, fichier: f, lu, lu2: dfr(d.date) };
      if (d.erreur) lignes.push({ ...r, k: 'bloque', pourquoi: `Lecture impossible : ${d.erreur}`, action: 'Saisir', href: `/depot/${d.id}` });
      else if (d.statut === 'a_valider') {
        const pq = d.perso_q ? 'Au nom d\'Emmanuel Nizard : société ou perso ?' : d.doublon ? `Doublon possible : même montant et même date que l'opération #${d.doublon}.`
          : !d.montant || !d.date ? 'Montant ou date illisible.' : !d.societe ? 'Société introuvable sur le document.' : 'Lecture à vérifier.';
        lignes.push({ ...r, k: 'valider', pourquoi: pq, cause: d.perso_q ? 'Société ou perso ?' : d.doublon ? 'Doublon possible' : !d.montant || !d.date ? 'Montant ou date illisible' : !d.societe ? 'Société introuvable' : 'À vérifier', action: d.doublon ? 'Comparer' : 'Valider', href: `/depot/${d.id}` });
      } else if (d.statut === 'hors') lignes.push({ ...r, k: 'ignore', pourquoi: 'Hors de nos sociétés : envoyé par email et retiré.', action: 'Voir le fichier', href: `/depot/${d.id}/fichier` });
      else if (d.statut === 'facturette') lignes.push({ ...r, k: 'fact', pourquoi: 'Aucune opération de ce montant pour l\'instant : rattachée automatiquement dès qu\'elle existe.', action: 'Voir le fichier', href: `/depot/${d.id}/fichier` });
      else if (d.statut === 'enregistre') lignes.push({ ...r, k: 'ok', pourquoi: d.type_doc === 'facturette' || d.type_doc === 'recu' ? 'Joint comme reçu de paiement.' : '', action: d.operation_id ? 'Voir l\'opération' : '', href: d.operation_id ? `/operations/${d.operation_id}/edit` : null });
      else lignes.push({ ...r, k: 'ignore', pourquoi: d.type_doc === 'confirmation' ? 'Confirmation de commande / devis : pas une facture, rien enregistré.' : 'Ignoré : doublon ou reçu d\'une facture déjà reçue.', action: 'Voir le fichier', href: `/depot/${d.id}/fichier` });
    }
    if (!ds.length && l.statut === 'termine') lignes.push({ ...base, k: 'ignore', fichier: l.nom, lu: '', pourquoi: 'Aucun document trouvé dans ce fichier.' });
  }
  const n = (k) => lignes.filter((x) => x.k === k).length;
  const compte = { tout: lignes.length, cours: n('file') + (actif ? 1 : 0), valider: n('valider'), bloque: n('bloque'), fact: n('fact'), ok: n('ok'), deja: n('deja'), ignore: n('ignore') };
  const causes = {};
  lignes.forEach((x) => { const c = x.k === 'bloque' ? 'Fichier illisible ou lecture impossible' : x.cause; if (c && ['bloque', 'valider'].includes(x.k)) causes[c] = (causes[c] || 0) + 1; });
  const derniers = lots.filter((l) => l.statut !== 'deja').slice(0, 6).map((l) => {
    const ds = deps.filter((d) => d.lot_id === l.id);
    const c = (st) => ds.filter((d) => d.statut === st && !d.erreur).length;
    const res = l.statut === 'en_cours' ? 'en cours' : ['erreur', 'interrompu'].includes(l.statut) ? 'bloqué'
      : l.nb_releves ? 'relevé importé' : [c('enregistre') && `${c('enregistre')} enregistré(s)`, c('a_valider') && `${c('a_valider')} à valider`,
        ds.filter((d) => d.erreur).length && `${ds.filter((d) => d.erreur).length} bloqué(s)`, c('facturette') && `${c('facturette')} facturette(s) en attente`].filter(Boolean).join(' · ') || 'rien enregistré';
    return { nom: l.nom, quand: fmtQ(l.created_at), source: SOURCE_LOT(l), res };
  });
  let progression = null;
  if (actif) {
    const ds = deps.filter((d) => d.lot_id === actif.id);
    progression = { nom: actif.nom, faites: actif.pages_traitees, total: actif.total_pages, derriere: enCours.length - 1,
      ok: ds.filter((d) => d.statut === 'enregistre').length, valider: ds.filter((d) => d.statut === 'a_valider' && !d.erreur).length,
      bloque: ds.filter((d) => d.erreur).length };
  }
  const f = req.query.f || 'tout';
  const GROUPES = { cours: ['file'], valider: ['valider'], bloque: ['bloque'], fact: ['fact'], ok: ['ok'], deja: ['deja'], ignore: ['ignore'] };
  const vues = lignes.filter((x) => !GROUPES[f] || GROUPES[f].includes(x.k));
  res.render('depots', { lignes: vues, compte, causes, derniers, progression, f });
});

async function relancerLot(id) {
  const { rows } = await pool.query("SELECT id, nom, data, mimetype, created_by FROM lots WHERE id=$1 AND statut IN ('erreur','interrompu') AND data IS NOT NULL", [id]);
  if (!rows[0]) return null;
  const l = rows[0];
  await pool.query('DELETE FROM depots WHERE lot_id=$1', [l.id]);
  await pool.query("UPDATE lots SET statut='en_cours', erreur=NULL, pages_traitees=0 WHERE id=$1", [l.id]);
  mettreEnFile(l.id, { buffer: l.data, mimetype: l.mimetype, originalname: l.nom }, l.created_by);
  return l;
}
app.post('/lot/:id/relancer', requireAuth, async (req, res) => {
  const l = await relancerLot(req.params.id);
  if (l) flash(req, `« ${l.nom} » relancé.`);
  res.redirect('/depots');
});
// Au démarrage : les lectures coupées par un redémarrage reprennent toutes seules, dans l'ordre de dépôt.
setTimeout(async () => {
  try {
    const { rows } = await pool.query("SELECT id FROM lots WHERE statut='interrompu' AND data IS NOT NULL ORDER BY id");
    for (const r of rows) await relancerLot(r.id);
    if (rows.length) console.log(`${rows.length} lecture(s) interrompue(s) relancée(s)`);
  } catch (e) { console.error('Relance :', e.message); }
}, 5000);

app.get('/lot/:id/fichier', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT nom, mimetype, data FROM lots WHERE id=$1', [req.params.id]);
  if (!rows[0] || !rows[0].data) return res.status(404).send('');
  res.set('Content-Type', rows[0].mimetype);
  res.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(rows[0].nom)}`);
  res.send(rows[0].data);
});

app.get('/lots/etat.json', requireAuth, async (req, res) => {
  const { rows } = await pool.query(`SELECT COUNT(*) FILTER (WHERE statut = 'en_cours')::int AS n,
      COUNT(*) FILTER (WHERE statut = 'en_cours' AND info = 'Dépôt groupé')::int AS groupe FROM lots`);
  res.json({ en_cours: rows[0].n, groupe: rows[0].groupe });
});

async function listeComptes() {
  const { rows } = await pool.query(`
    SELECT c.*, e.nom AS entite,
      COUNT(l.id) FILTER (WHERE l.operation_id IS NULL AND l.releve_carte_id IS NULL AND NOT l.ignoree AND l.note_frais_id IS NULL AND NOT l.intergroup
        AND COALESCE(f.mode, '') NOT IN ('session', 'rien') AND l.libelle !~* 'REMUNERATION' AND NOT hors_exercice(l.compte_id, l.date_op))::int AS a_rapprocher
    FROM comptes c LEFT JOIN entites e ON e.id = c.entite_id LEFT JOIN lignes l ON l.compte_id = c.id
    LEFT JOIN fournisseurs f ON f.id = l.fournisseur_id
    GROUP BY c.id, e.nom ORDER BY e.nom NULLS LAST, c.banque, c.nature`);
  return rows.map((c) => ({ ...c, libelle: nomCompte(c) }));
}
function nomCompte(c) {
  const type = c.banque === 'AMEX' ? 'Carte AMEX' : c.nature === 'carte' ? `Carte ${c.banque}` : `Compte ${c.banque}`;
  return `${type}${c.numero ? ' …' + c.numero : ''} — ${c.entite || 'société à préciser'}`;
}
async function libelleCompte(id) {
  const { rows } = await pool.query('SELECT c.*, e.nom AS entite FROM comptes c LEFT JOIN entites e ON e.id = c.entite_id WHERE c.id=$1', [id]);
  return rows[0] ? { ...rows[0], libelle: nomCompte(rows[0]) } : null;
}

async function etatLot(id) {
  const { rows } = await pool.query('SELECT * FROM lots WHERE id=$1', [id]);
  if (!rows[0]) return null;
  const { rows: depots } = await pool.query(
    `SELECT id, page, ordre, statut, erreur, resultat->>'fournisseur' AS fournisseur,
       resultat->>'montant_ttc' AS montant_ttc, resultat->>'date' AS date,
       EXISTS (SELECT 1 FROM operations o WHERE o.montant_ttc = (d.resultat->>'montant_ttc')::numeric
         AND o.date_op = (d.resultat->>'date')::date) AS doublon
     FROM depots d WHERE lot_id=$1 ORDER BY page, ordre`, [id]);
  const { rows: rel } = await pool.query(`
    SELECT r.id, r.compte_id, r.periode_debut, r.periode_fin, r.nb_doublons,
      COUNT(l.id)::int AS nb_lignes,
      COUNT(l.id) FILTER (WHERE l.operation_id IS NOT NULL OR l.releve_carte_id IS NOT NULL)::int AS nb_rapprochees
    FROM releves r LEFT JOIN lignes l ON l.releve_id = r.id
    WHERE r.lot_id = $1 GROUP BY r.id ORDER BY r.id`, [id]);
  for (const r of rel) r.compte = await libelleCompte(r.compte_id);
  const releve = rel[0] || null;
  return { lot: rows[0], depots, releve, relevesLot: rel };
}

app.get('/lot/:id', requireAuth, async (req, res) => {
  const e = await etatLot(req.params.id);
  if (!e) return res.redirect('/');
  const aValider = e.depots.filter((d) => d.statut === 'a_valider');
  // Note de frais reconnue : on ouvre sa fiche.
  if (e.lot.nature === 'note_frais' && /^Note de frais n° \d+/.test(e.lot.info || '')) return res.redirect(`/notes-frais/${e.lot.info.match(/\d+/)[0]}`);
  if (!req.query.liste) {
    // Dès qu'un ticket est lu, on ouvre son formulaire.
    if (aValider.length) return res.redirect(`/depot/${aValider[0].id}`);
    // Lot de tickets entièrement traité : on passe au dépôt suivant, ou on revient aux opérations.
    if (e.lot.statut === 'termine' && !e.releve) return res.redirect(await prochainLot());
  }
  res.render('lot', { ...e, aValider });
});

app.get('/lot/:id/etat.json', requireAuth, async (req, res) => {
  const e = await etatLot(req.params.id);
  if (!e) return res.status(404).json({});
  res.json({ statut: e.lot.statut, total: e.lot.total_pages, faites: e.lot.pages_traitees,
    tickets: e.releve ? e.releve.nb_lignes : e.depots.length,
    a_valider: e.depots.filter((d) => d.statut === 'a_valider').length });
});

// Relit un document en attente de validation (analyse refaite, même ticket repris sur la page).
app.post('/depot/:id/relire', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT id, data, mimetype, resultat FROM depots WHERE id=$1', [req.params.id]);
  const d = rows[0];
  if (!d) return res.redirect('/operations');
  try {
    const { categories } = await refs();
    const docs = await analyser(d.data, d.mimetype, categories.map((c) => c.nom));
    const r = d.resultat || {};
    const doc = docs.find((x) => r.numero_facture && x.numero_facture === r.numero_facture)
      || docs.find((x) => r.position && x.position === r.position) || (docs.length === 1 ? docs[0] : null) || docs[0];
    // Ce que la nouvelle lecture ne voit pas (null) garde la valeur de la précédente.
    const garde = doc ? Object.fromEntries(Object.entries(doc).filter(([, x]) => x !== null && x !== undefined && x !== '')) : null;
    const nouveau = doc ? { ...r, ...garde } : null;
    // Document en devise : l'ancien montant (lu comme des euros) ne vaut plus, les euros seront estimés au cours du jour.
    if (nouveau && nouveau.devise && nouveau.devise !== 'EUR') { nouveau.montant_ttc = null; nouveau.tva = null; nouveau.montant_ht = null; }
    if (doc) await pool.query('UPDATE depots SET resultat=$2 WHERE id=$1', [d.id, nouveau]);
    flash(req, doc ? 'Document relu.' : 'Rien de lisible sur ce document.', doc ? 'ok' : 'err');
  } catch (e) { flash(req, `Relecture impossible : ${e.message}`, 'err'); }
  res.redirect(`/depot/${d.id}`);
});

app.get('/depot/:id', requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    'SELECT id, lot_id, page, nom, mimetype, resultat, erreur, statut FROM depots WHERE id=$1', [req.params.id]);
  const d = rows[0];
  if (!d) return res.redirect('/operations');
  if (d.statut !== 'a_valider') return res.redirect(d.lot_id ? `/lot/${d.lot_id}?liste=1` : '/operations');
  const r = d.resultat || {};
  const { entites, categories } = await refs();
  if (!r.societe_nom) r.societe_nom = await releves.societeDepuisCarte(r);
  const ent = entites.find((e) => e.nom === r.societe_nom);
  const vente = r.sens === 'vente';
  const cat = categories.find((c) => c.nom === (vente && !/ventes|loyers per/i.test(r.categorie || '') ? 'Ventes / honoraires' : r.categorie));
  const op = {
    date_op: r.date || new Date().toISOString().slice(0, 10),
    type: vente ? 'recette' : 'depense',
    // Dépense à valider : « Réglé » par défaut (ticket payé sur place à la date du document ; facture classique
    // par virement), à confirmer par l'utilisateur.
    reglement: vente ? 'Non réglé' : 'Réglé',
    date_paiement: !vente && ['recu', 'facturette', 'ticket'].includes(r.type_document) ? r.date : undefined,
    livraison: !vente && r.type_document === 'ticket' ? 'Livré' : undefined,
    entite_id: ent ? ent.id : null,
    categorie_id: cat ? cat.id : null,
    libelle: r.libelle || (r.fournisseur ? `${vente ? 'Facture' : 'Achat'} ${r.fournisseur}` : ''),
    tiers: r.fournisseur || '',
    montant_ttc: r.montant_ttc,
    tva: r.tva,
    // Facture classique : virement par défaut (CIC ; Memmi a plusieurs banques, donc à préciser).
    paiement: (await releves.paiementDepuisDocument(r)) || (!vente && r.societe_nom !== 'Memmi' && !['recu', 'facturette', 'ticket'].includes(r.type_document) ? 'Virement / prélèvement CIC' : ''),
    carte: r.carte || '',
    notes: r.mentions_manuscrites ? `Manuscrit : ${r.mentions_manuscrites}` : '',
    invites: r.invites || '',
    objet: r.objet || '',
    type_document: r.type_document || null,
    devise: r.devise || 'EUR',
    montant_devise: r.montant_devise ?? null,
    investissement: !!r.investissement,
    amort_annees: r.duree_amortissement || null,
    traduction: r.traduction || null,
  };
  // Document en devise étrangère : montant en euros estimé au cours BCE du jour du document.
  if (op.devise !== 'EUR' && op.montant_devise && (op.montant_ttc == null || Number(op.montant_ttc) === Number(op.montant_devise))) {
    const c = await coursEnEuros(op.devise, op.date_op);
    if (c) { op.montant_ttc = Math.round(op.montant_devise * c.cours * 100) / 100; op.cours_estime = +c.cours.toFixed(5); op.cours_date = new Date(c.date).toLocaleDateString('fr-FR'); }
  }
  op.categorie = cat ? cat.nom : null;
  op.alertes = conformite(op);
  let position = null;
  if (d.lot_id) {
    const { rows: tous } = await pool.query(
      'SELECT id, statut FROM depots WHERE lot_id=$1 ORDER BY page, ordre', [d.lot_id]);
    position = { rang: tous.findIndex((x) => x.id === d.id) + 1, total: tous.length,
      restants: tous.filter((x) => x.statut === 'a_valider').length };
  }
  // Doublon probable : une opération déjà saisie avec le même montant et la même date.
  let doublons = [];
  if (r.montant_ttc && r.date) {
    ({ rows: doublons } = await pool.query(
      `SELECT o.id, o.date_op, o.tiers, o.libelle, o.montant_ttc, o.justif_type, e.nom AS entite FROM operations o
       LEFT JOIN entites e ON e.id = o.entite_id
       WHERE o.montant_ttc = $1 AND o.date_op = $2 AND o.id IS DISTINCT FROM $3 ORDER BY o.id`, [r.montant_ttc, r.date, d.operation_id || null]));
  }
  // Reçu de paiement : on propose de le rattacher à la facture déjà saisie.
  let factureRecu = null;
  if (r.type_document === 'recu' || r.type_document === 'facturette') {
    const id = await factureDuRecu(r);
    if (id) {
      const { rows: fr } = await pool.query(
        'SELECT o.id, o.date_op, o.tiers, o.libelle, o.montant_ttc, e.nom AS entite FROM operations o LEFT JOIN entites e ON e.id = o.entite_id WHERE o.id=$1', [id]);
      factureRecu = fr[0] || null;
    }
  }
  op.numero_facture = r.numero_facture || '';
  res.render('operation_form', { op, depot: d, position, doublons, factureRecu, entites, categories, moyens: await moyensParEntite(), destinations: await destinationsHors() });
});

// Fusion : le document déposé est ajouté à la suite du justificatif de l'opération existante (un seul PDF).
async function enPdf(buf, type) {
  if (/pdf/.test(type || '')) return PDFDocument.load(buf, { ignoreEncryption: true });
  const doc = await PDFDocument.create();
  const jpg = await sharp(buf).rotate().jpeg({ quality: 88 }).toBuffer();
  const img = await doc.embedJpg(jpg);
  const page = doc.addPage([img.width, img.height]);
  page.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
  return doc;
}
app.post('/depot/:id/fusionner/:op', requireAuth, async (req, res) => {
  const { rows: d } = await pool.query('SELECT id, nom, mimetype, data FROM depots WHERE id=$1', [req.params.id]);
  const { rows: o } = await pool.query('SELECT id, justif_nom, justif_type, COALESCE(justif_orig, justif_data) AS data FROM operations WHERE id=$1', [req.params.op]);
  if (!d[0] || !o[0]) return res.redirect('/depots');
  const sortie = await PDFDocument.create();
  for (const [buf, type] of [[o[0].data, o[0].justif_type], [d[0].data, d[0].mimetype]].filter(([b]) => b)) {
    const src = await enPdf(buf, type);
    (await sortie.copyPages(src, src.getPageIndices())).forEach((pg) => sortie.addPage(pg));
  }
  const nom = `${(o[0].justif_nom || 'justificatif').replace(/\.[^.]+$/, '')} + ${d[0].nom.replace(/\.[^.]+$/, '')}.pdf`;
  await pool.query(`UPDATE operations SET justif_nom=$1, justif_type='application/pdf', justif_data=$2, justif_orig=NULL, traduction='', updated_at=NOW() WHERE id=$3`,
    [nom, Buffer.from(await sortie.save()), o[0].id]);
  await tamponner(o[0].id, libPaiement);
  await pool.query("UPDATE depots SET statut='enregistre', operation_id=$2 WHERE id=$1", [d[0].id, o[0].id]);
  flash(req, `« ${d[0].nom} » ajouté au justificatif de l'opération existante.`);
  res.redirect(await prochainDepot(d[0].id));
});

// Deux opérations pour la même dépense : le justificatif de :id est ajouté à celui de :cible (un PDF), puis :id est supprimée.
app.post('/operations/:id/fusionner/:cible', requireAuth, async (req, res) => {
  const { rows: src } = await pool.query('SELECT id, justif_nom, justif_type, COALESCE(justif_orig, justif_data) AS data FROM operations WHERE id=$1', [req.params.id]);
  const { rows: dst } = await pool.query('SELECT id, justif_nom, justif_type, COALESCE(justif_orig, justif_data) AS data FROM operations WHERE id=$1', [req.params.cible]);
  if (!src[0] || !dst[0] || src[0].id === dst[0].id) return res.redirect('/operations');
  if (src[0].data) {
    const sortie = await PDFDocument.create();
    for (const [buf, type] of [[dst[0].data, dst[0].justif_type], [src[0].data, src[0].justif_type]].filter(([b]) => b)) {
      const doc = await enPdf(buf, type);
      (await sortie.copyPages(doc, doc.getPageIndices())).forEach((pg) => sortie.addPage(pg));
    }
    const nom = dst[0].justif_nom ? `${dst[0].justif_nom.replace(/\.[^.]+$/, '')} + ${(src[0].justif_nom || 'document').replace(/\.[^.]+$/, '')}.pdf` : src[0].justif_nom;
    await pool.query(`UPDATE operations SET justif_nom=$1, justif_type='application/pdf', justif_data=$2, justif_orig=NULL, traduction='', updated_at=NOW() WHERE id=$3`,
      [nom, Buffer.from(await sortie.save()), dst[0].id]);
    await tamponner(dst[0].id, libPaiement);
  }
  // Liens repris par l'opération gardée.
  await pool.query('UPDATE lignes SET operation_id=$2 WHERE operation_id=$1 AND NOT EXISTS (SELECT 1 FROM lignes WHERE operation_id=$2)', [src[0].id, dst[0].id]);
  await pool.query('UPDATE lignes SET operation_id=NULL WHERE operation_id=$1', [src[0].id]);
  await pool.query('UPDATE depots SET operation_id=$2 WHERE operation_id=$1', [src[0].id, dst[0].id]);
  await pool.query('DELETE FROM operations WHERE id=$1', [src[0].id]);
  flash(req, `Opération n° ${src[0].id} fusionnée dans la n° ${dst[0].id}.`);
  res.redirect(`/operations/${dst[0].id}/edit`);
});

app.post('/depot/:id/remplacer/:op', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT id, lot_id, nom, mimetype, data, resultat FROM depots WHERE id=$1', [req.params.id]);
  if (!rows[0]) return res.redirect('/depots');
  await remplacerJustificatif(Number(req.params.op), rows[0], rows[0].resultat || {});
  flash(req, `Justificatif de l'opération remplacé par « ${rows[0].nom} ».`);
  res.redirect(await prochainDepot(rows[0].id));
});

app.get('/depot/:id/fichier', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT nom, mimetype, data FROM depots WHERE id=$1', [req.params.id]);
  if (!rows[0]) return res.status(404).send('Introuvable');
  res.set('Content-Type', /^text\//.test(rows[0].mimetype || '') ? `${rows[0].mimetype}; charset=utf-8` : rows[0].mimetype);
  res.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(rows[0].nom)}`);
  res.send(rows[0].data);
});

// Après un ticket : le suivant du même dépôt, sinon on attend la suite de sa lecture,
// sinon le dépôt suivant en attente, sinon retour aux opérations.
async function prochainDepot(depotId) {
  const { rows } = await pool.query(
    `SELECT d2.id, d1.lot_id, l.statut FROM depots d1 JOIN lots l ON l.id = d1.lot_id
     LEFT JOIN depots d2 ON d2.lot_id = d1.lot_id AND d2.statut = 'a_valider'
     WHERE d1.id = $1 ORDER BY d2.page, d2.ordre LIMIT 1`, [depotId]);
  if (!rows[0]) return prochainLot();
  if (rows[0].id) return `/depot/${rows[0].id}`;
  if (rows[0].statut === 'en_cours') return `/lot/${rows[0].lot_id}`;
  return prochainLot();
}

async function prochainLot() {
  const { rows } = await pool.query(`
    SELECT l.id FROM lots l
    WHERE l.created_at > NOW() - INTERVAL '1 day' AND NOT EXISTS (SELECT 1 FROM releves r WHERE r.lot_id = l.id)
      AND ((l.statut = 'en_cours' AND NOT l.auto) OR EXISTS (SELECT 1 FROM depots d WHERE d.lot_id = l.id AND d.statut = 'a_valider'))
    ORDER BY l.id LIMIT 1`);
  return rows[0] ? `/lot/${rows[0].id}` : '/operations?fini=1';
}

app.post('/depot/:id/rattacher', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT id, nom, mimetype, data, resultat FROM depots WHERE id=$1', [req.params.id]);
  const d = rows[0];
  if (!d) return res.redirect('/operations');
  const opId = Number(req.body.operation_id);
  await rattacherRecu(opId, d.resultat || {}, { nom: d.nom, mimetype: d.mimetype, data: d.data });
  await pool.query("UPDATE depots SET statut='enregistre', operation_id=$2 WHERE id=$1", [d.id, opId]);
  flash(req, 'Reçu rattaché à la facture : date et moyen de paiement enregistrés.');
  res.redirect(await prochainDepot(d.id));
});

app.get('/operations/:id/recu', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT recu_nom, recu_type, recu_data FROM operations WHERE id=$1', [req.params.id]);
  const r = rows[0];
  if (!r || !r.recu_data) return res.status(404).send('Pas de reçu');
  res.set('Content-Type', r.recu_type || 'application/octet-stream');
  res.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(r.recu_nom)}`);
  res.send(r.recu_data);
});

// Pièce personnelle d'Emmanuel : pas d'opération ni de rapprochement, juste listée dans « Perso ».
app.post('/depot/:id/perso', requireAuth, async (req, res) => {
  await pool.query("UPDATE depots SET statut='perso' WHERE id=$1 AND statut='a_valider'", [req.params.id]);
  flash(req, 'Pièce classée en perso.');
  res.redirect(await prochainDepot(req.params.id));
});
app.post('/depot/:id/pas-perso', requireAuth, async (req, res) => {
  await pool.query("UPDATE depots SET statut='a_valider' WHERE id=$1 AND statut IN ('perso', 'cabinet')", [req.params.id]);
  res.redirect(`/depot/${req.params.id}`);
});
app.get(['/perso', '/cabinet'], requireAuth, async (req, res) => {
  const dest = req.path === '/cabinet' ? 'cabinet' : 'perso';
  const { rows } = await pool.query(`SELECT d.id, d.nom, d.created_at, d.resultat->>'fournisseur' AS fournisseur,
      NULLIF(d.resultat->>'date', '') AS date, NULLIF(d.resultat->>'montant_ttc', '')::numeric AS montant,
      d.resultat->>'type_document' AS type_doc, d.resultat->>'libelle' AS libelle,
      COALESCE(d.resultat->>'paiement_perso', CASE WHEN d.resultat->>'carte' ~ '1003' THEN 'CB Amex Perso' END) AS paiement
    FROM depots d WHERE d.statut = $1 ORDER BY NULLIF(d.resultat->>'date', '') DESC NULLS LAST, d.id DESC`, [dest]);
  res.render('perso', { pieces: rows, dest });
});

app.post('/depot/:id/ignorer', requireAuth, async (req, res) => {
  await pool.query("UPDATE depots SET statut='ignore' WHERE id=$1", [req.params.id]);
  flash(req, 'Ticket ignoré.');
  res.redirect(await prochainDepot(req.params.id));
});

app.get('/operations', requireAuth, async (req, res) => {
  // Filtres gardés en mémoire (session) : sans paramètre, on reprend les derniers ; ?reset=1 les efface.
  if (req.query.reset) { delete req.session.filtresAchats; return res.redirect('/operations'); }
  let rq = req.query;
  if (Object.keys(rq).length) req.session.filtresAchats = { ...rq };
  else if (req.session.filtresAchats) rq = req.session.filtresAchats;
  const q = { annee: String(new Date().getFullYear()), ...rq };
  if (rq.annee === '') q.annee = '';
  const { sql, params } = buildFilters(q);
  const { rows } = await pool.query(`${OPS_SELECT} ${sql} ORDER BY o.date_op DESC, o.id DESC`, params);
  rows.forEach((o) => { o.alertes = conformite(o); });
  const comptesCouv = await couvertureComptes();
  rows.forEach((o) => { o.avenir = releveAVenir(o, comptesCouv); });
  // Filtres « Non rapprochés » / « Relevé à venir » : séparés selon la couverture des relevés.
  if (q.rappro === 'non') rows.splice(0, rows.length, ...rows.filter((o) => !o.avenir));
  if (q.rappro === 'avenir') rows.splice(0, rows.length, ...rows.filter((o) => o.avenir));
  const tot = rows.reduce((a, r) => {
    const m = Number(r.montant_ttc);
    if (r.type === 'recette') a.recettes += m; else a.depenses += m;
    return a;
  }, { recettes: 0, depenses: 0 });
  const { rows: annees } = await pool.query(
    'SELECT DISTINCT EXTRACT(YEAR FROM date_op)::int AS a FROM operations ORDER BY a DESC');
  const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v)).toString();
  // Dépôts pas encore validés (tickets lus en attente, lectures en cours).
  const { rows: enAttente } = await pool.query(`
    SELECT l.id, l.nom, l.statut, COUNT(d.id) FILTER (WHERE d.statut = 'a_valider')::int AS restants
    FROM lots l LEFT JOIN depots d ON d.lot_id = l.id
    WHERE NOT EXISTS (SELECT 1 FROM releves r WHERE r.lot_id = l.id)
    GROUP BY l.id
    HAVING (l.statut = 'en_cours' AND NOT l.auto AND l.created_at > NOW() - INTERVAL '1 day') OR COUNT(d.id) FILTER (WHERE d.statut = 'a_valider') > 0
    ORDER BY l.id`);
  res.render('operations', { ops: rows, tot, q, qs, annees: annees.map((x) => x.a), enAttente, aChercher: comptesCouv.filter((c) => c.aChercher),
    iaActive: !!process.env.ANTHROPIC_API_KEY, ...(await refs()) });
});

app.get('/operations/new', requireAuth, async (req, res) => {
  const r = await refs();
  let op = { date_op: new Date().toISOString().slice(0, 10), type: 'depense', entite_id: Number(req.query.entite) || null };
  let ligne = null;
  if (req.query.ligne) {
    const { rows } = await pool.query(
      `SELECT l.*, c.entite_id, c.nature, c.banque, f.nom AS fournisseur FROM lignes l JOIN comptes c ON c.id = l.compte_id
       LEFT JOIN fournisseurs f ON f.id = l.fournisseur_id WHERE l.id=$1`, [req.query.ligne]);
    ligne = rows[0] || null;
    if (ligne) {
      const cat = r.categories.find((c) => c.nom === ligne.categorie);
      const d = ligne.date_op;
      op = {
        date_op: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
        type: Number(ligne.montant) < 0 ? 'depense' : 'recette', entite_id: ligne.entite_id,
        categorie_id: cat ? cat.id : null, libelle: ligne.libelle, montant_ttc: Math.abs(Number(ligne.montant)),
        tiers: ligne.fournisseur || '',
        paiement: releves.paiementAttendu(ligne),
      };
    }
  }
  res.render('operation_form', { op, ligne, ...r });
});

// Règlement en plusieurs fois : enregistre les échéances et en déduit le statut de règlement.
async function enregistrerReglements(opId, b, montantTtc) {
  await pool.query('DELETE FROM reglements WHERE operation_id=$1', [opId]);
  if (!b.plusieurs_fois) return;
  const arr = (x) => [].concat(x === undefined ? [] : x);
  const dates = arr(b['reg_date[]'] ?? b.reg_date), montants = arr(b['reg_montant[]'] ?? b.reg_montant), modes = arr(b['reg_paiement[]'] ?? b.reg_paiement);
  let total = 0;
  for (let i = 0; i < montants.length; i++) {
    const m = toNum(montants[i]);
    if (!m || Number.isNaN(m)) continue;
    total += m;
    await pool.query('INSERT INTO reglements (operation_id, date_reg, montant, paiement) VALUES ($1,$2,$3,$4)',
      [opId, dates[i] || null, m, PAIEMENTS.includes(modes[i]) ? modes[i] : null]);
  }
  const statut = total <= 0 ? 'Non réglé' : total + 0.005 >= montantTtc ? 'Réglé' : 'Partiellement réglé';
  await pool.query('UPDATE operations SET reglement=$1 WHERE id=$2', [statut, opId]);
}

// Carte saisie avec son moyen de paiement (« •••• 1001 » + AMEX) : retenue pour les prochains documents.
async function apprendreCarte(carte, paiement) {
  const m = carte && String(carte).match(/(\d{4})\D*$/);
  if (!m || !['CB CIC', 'AMEX'].includes(paiement)) return;
  await pool.query('INSERT INTO cartes (numero, paiement) VALUES ($1,$2) ON CONFLICT (numero) DO UPDATE SET paiement=EXCLUDED.paiement', [m[1], paiement]);
  await releves.appliquerCartes();
}

function opValues(b) {
  return [
    b.entite_id === 'inconnue' ? null : Number(b.entite_id), b.date_op, b.type === 'recette' ? 'recette' : 'depense',
    b.categorie_id ? Number(b.categorie_id) : null, (b.libelle || '').trim(), (b.tiers || '').trim() || null,
    toNum(b.montant_ttc), toNum(b.tva), (b.notes || '').trim() || null,
    PAIEMENTS.includes(b.paiement) ? b.paiement : null, (b.carte || '').trim() || null,
    LIVRAISONS.includes(b.livraison) ? b.livraison : null,
    REGLEMENTS.includes(b.reglement) ? b.reglement : null,
    b.montant_debite ? toNum(b.montant_debite) : null,
    (b.numero_facture || '').trim() || null,
    b.date_paiement || null,
  ];
}

function validOp(v) {
  return (v[0] || v[0] === null) && v[1] && v[4] && !Number.isNaN(v[6]) && !Number.isNaN(v[7]);
}

// Repas / réception (dépense) : invités et objet obligatoires.
async function repasIncomplet(v, b) {
  if (v[2] !== 'depense' || !v[3]) return false;
  const { rows } = await pool.query('SELECT nom FROM categories WHERE id=$1', [v[3]]);
  return estRepas(rows[0] && rows[0].nom) && (!(b.invites || '').trim() || !(b.objet || '').trim());
}
const MSG_REPAS = 'Repas / réception : les invités (noms, fonctions, sociétés) et l\'objet du rendez-vous sont obligatoires.';

// Investissement : nature choisie sur la fiche (dépense ou investissement), durée et mise en service.
async function enregistrerInvest(opId, b) {
  if (b.investissement === undefined) return;
  const inv = b.investissement === '1' && b.type !== 'recette';
  const ans = inv && b.amort_annees ? Number(String(b.amort_annees).replace(',', '.')) : null;
  await pool.query(`UPDATE operations SET investissement=$2, amort_annees=$3, amort_debut=CASE WHEN $2 THEN COALESCE($4::date, date_op) END,
    invest_a_confirmer=FALSE WHERE id=$1`,
    [opId, inv, Number.isFinite(ans) && ans > 0 ? ans : null, inv && b.amort_debut ? b.amort_debut : null]);
}

// Devise du document (et traduction lue au dépôt) : enregistrées avant le tampon.
async function enregistrerDevise(opId, b, traduction) {
  await enregistrerInvest(opId, b);
  if (b.attente_complement !== undefined) {
    await pool.query('UPDATE operations SET attente_complement=$2 WHERE id=$1', [opId, String(b.attente_complement).trim() || null]);
  }
  const devise = /^[A-Z]{3}$/.test(b.devise || '') && b.devise !== 'EUR' ? b.devise : null;
  const md = devise && b.montant_devise ? Number(String(b.montant_devise).replace(/\s/g, '').replace(',', '.')) : null;
  await pool.query('UPDATE operations SET devise=$2, montant_devise=$3 WHERE id=$1', [opId, devise, Number.isFinite(md) ? md : null]);
  if (traduction !== undefined) await pool.query('UPDATE operations SET traduction=$2 WHERE id=$1 AND traduction IS NULL', [opId, traduction]);
}

// Document en devise sans montant en euros saisi : estimé au cours BCE du jour du document.
async function estimerEuros(b) {
  if (String(b.montant_ttc || '').trim() || !b.devise || b.devise === 'EUR' || !b.montant_devise || !b.date_op) return;
  const md = toNum(b.montant_devise);
  const c = Number.isFinite(md) ? await coursEnEuros(b.devise, b.date_op) : null;
  if (c) { b.montant_ttc = String(Math.round(md * c.cours * 100) / 100); b.tva = '0'; }
}

app.post('/operations', requireAuth, upload.single('justificatif'), async (req, res) => {
  // Société « Emmanuel Nizard » : pièce perso, rangée dans l'onglet Perso avec les valeurs saisies, sans opération.
  if (['perso', 'cabinet'].includes(req.body.entite_id) && Number(req.body.depot_id)) {
    const b = req.body, maj = {};
    if (b.tiers) maj.fournisseur = b.tiers.trim();
    if (b.libelle) maj.libelle = b.libelle.trim();
    if (b.date_op) maj.date = b.date_op;
    if (b.paiement_perso) maj.paiement_perso = b.paiement_perso;
    if (b.montant_ttc && !Number.isNaN(Number(String(b.montant_ttc).replace(',', '.')))) maj.montant_ttc = Number(String(b.montant_ttc).replace(',', '.'));
    await pool.query("UPDATE depots SET statut=$3, resultat = COALESCE(resultat, '{}'::jsonb) || $2::jsonb WHERE id=$1 AND statut='a_valider'",
      [Number(b.depot_id), JSON.stringify(maj), b.entite_id]);
    flash(req, b.entite_id === 'cabinet' ? 'Pièce classée pour le Cabinet.' : 'Pièce classée en perso.');
    return res.redirect(await prochainDepot(Number(b.depot_id)));
  }
  await estimerEuros(req.body);
  const v = opValues(req.body);
  if (validOp(v) && await repasIncomplet(v, req.body)) {
    flash(req, MSG_REPAS, 'err');
    return res.redirect(req.body.depot_id ? `/depot/${Number(req.body.depot_id)}` : '/operations/new');
  }
  if (!validOp(v)) {
    flash(req, 'Champs obligatoires manquants ou montant invalide.', 'err');
    return res.redirect(req.body.depot_id ? `/depot/${Number(req.body.depot_id)}` : '/operations/new');
  }
  let f = req.file ? { nom: req.file.originalname, type: req.file.mimetype, data: req.file.buffer } : null;
  const depotId = Number(req.body.depot_id) || null;
  // Ce que porte le document lui-même (lu au dépôt) : société et moyen de paiement, imprimés ou manuscrits.
  let docSociete = null, docPaiement = null, docInvites = null, typeDoc = null, traductionDoc;
  const invites = (req.body.invites || '').trim() || null, objet = (req.body.objet || '').trim() || null;
  if (depotId) {
    const { rows } = await pool.query('SELECT nom, mimetype, data, resultat FROM depots WHERE id=$1', [depotId]);
    if (rows[0]) {
      if (!f) f = { nom: rows[0].nom, type: rows[0].mimetype, data: rows[0].data };
      const r = rows[0].resultat || {};
      docSociete = !!r.societe; docPaiement = !!(r.paiement || r.carte);
      docInvites = !!r.invites; typeDoc = r.type_document || null;
      // Traduction lue au dépôt (ticket étranger) : '' si le document est en français (rien à ajouter).
      if (r.langue) traductionDoc = r.traduction || '';
    }
  }
  // Justificatif d'un débit déjà enregistré d'office depuis le relevé (session annuelle, rien à faire) : on complète
  // cette opération plutôt que d'en créer une seconde.
  const provisoire = f && !req.body.ligne_id
    ? await releves.trouverProvisoire([v[6], v[13]].filter(Boolean), v[1], v[5]) : null;
  if (provisoire) {
    await pool.query(`UPDATE operations SET entite_id=COALESCE($1, entite_id), date_op=$2, type=$3, categorie_id=COALESCE($4, categorie_id),
        libelle=$5, tiers=COALESCE($6, tiers), tva=$7, notes=$8, carte=COALESCE($9, carte), livraison=$10,
        numero_facture=COALESCE($11, numero_facture), justif_nom=$12, justif_type=$13, justif_data=$14, justif_attendu=FALSE,
        justif_orig=NULL, traduction=NULL, doc_a_societe=$16, doc_a_paiement=$17, updated_at=NOW()
      WHERE id=$15`,
      [v[0], v[1], v[2], v[3], v[4], v[5], v[7], v[8] || 'Justificatif déposé et rattaché à l\'opération du relevé', v[10], v[11], v[14],
        f.nom, f.type, f.data, provisoire, docSociete, docPaiement]);
    await pool.query('UPDATE operations SET invites=$1, objet=$2, doc_a_invites=$3, type_document=$4, reglement_saisi=TRUE, perso=$6 WHERE id=$5', [invites, objet, docInvites, typeDoc, provisoire, !!req.body.perso]);
    await enregistrerDevise(provisoire, req.body, traductionDoc);
    await tamponner(provisoire, libPaiement);
    if (v[2] === 'depense') await fournisseurs.lierOperation(provisoire, v[5]);
    flash(req, 'Justificatif rattaché à l\'opération déjà présente sur le relevé.');
    if (depotId) {
      await pool.query("UPDATE depots SET statut='enregistre', operation_id=$2 WHERE id=$1", [depotId, provisoire]);
      return res.redirect(await prochainDepot(depotId));
    }
    return res.redirect('/operations');
  }
  const { rows: ins } = await pool.query(
    `INSERT INTO operations (entite_id, date_op, type, categorie_id, libelle, tiers, montant_ttc, tva, notes,
       paiement, carte, livraison, reglement, montant_debite, numero_facture, date_paiement, justif_nom, justif_type, justif_data, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
    [...v, f ? f.nom : null, f ? f.type : null, f ? f.data : null, req.session.user.id]);
  const opId = ins[0].id;
  await pool.query(`UPDATE operations SET doc_a_societe=$1, doc_a_paiement=$2, invites=$4, objet=$5, doc_a_invites=$6,
      type_document=$7, reglement_saisi=TRUE, perso=$8 WHERE id=$3`, [docSociete, docPaiement, opId, invites, objet, docInvites, typeDoc, !!req.body.perso]);
  await enregistrerDevise(opId, req.body, traductionDoc);
  await tamponner(opId, libPaiement);
  if (v[2] === 'depense') await fournisseurs.lierOperation(opId, v[5]);
  await apprendreCarte(v[10], v[9]);
  await enregistrerReglements(opId, req.body, v[6]);
  if (req.body.ligne_id) {
    await pool.query('UPDATE lignes SET operation_id=$1 WHERE id=$2 AND operation_id IS NULL',
      [opId, Number(req.body.ligne_id)]).catch(() => {});
    await releves.attribuerSocietes();
  } else {
    releves.rapprocher().catch((e) => console.error('Rapprochement :', e.message));
  }
  fournisseurs.mettreAJour();
  flash(req, 'Opération enregistrée.');
  if (req.body.ligne_id) {
    const { rows } = await pool.query('SELECT compte_id FROM lignes WHERE id=$1', [Number(req.body.ligne_id)]);
    return res.redirect(`/rapprochement?compte=${rows[0] ? rows[0].compte_id : ''}`);
  }
  traiterFacturettes().catch((e) => console.error('Facturettes :', e));
  if (depotId) {
    await pool.query("UPDATE depots SET statut='enregistre', operation_id=$2 WHERE id=$1", [depotId, opId]);
    return res.redirect(await prochainDepot(depotId));
  }
  res.redirect(req.body.encore ? `/operations/new?entite=${v[0]}` : '/operations');
});

// Justificatif à l'envers : tourné d'un demi-tour (ou d'un quart), puis relu (langue, traduction) et retamponné.
app.post('/operations/:id/pivoter', requireAuth, async (req, res) => {
  const angle = [90, 180, 270].includes(Number((req.body || {}).angle)) ? Number(req.body.angle) : 180;
  const { rows } = await pool.query(`SELECT COALESCE(justif_orig, justif_data) AS doc,
      COALESCE(CASE WHEN justif_orig IS NOT NULL THEN justif_orig_type END, justif_type) AS type FROM operations WHERE id=$1`, [req.params.id]);
  const o = rows[0];
  if (!o || !o.doc) return res.redirect(`/operations/${req.params.id}/edit`);
  let doc;
  if (/pdf/.test(o.type)) {
    const pdf = await PDFDocument.load(o.doc, { ignoreEncryption: true });
    pdf.getPages().forEach((p) => p.setRotation(degrees((p.getRotation().angle + angle) % 360)));
    doc = Buffer.from(await pdf.save());
  } else {
    doc = await sharp(o.doc).rotate().rotate(angle).toBuffer();
  }
  await pool.query(`UPDATE operations SET justif_data=$2, justif_orig=NULL, justif_type=$3, justif_orig_type=NULL, traduction=NULL WHERE id=$1`,
    [req.params.id, doc, o.type]);
  await tamponner(req.params.id, libPaiement, { attendre: true });
  flash(req, 'Justificatif retourné.');
  res.redirect(`/operations/${req.params.id}/edit`);
});

app.post('/operations/:id/recu/retirer', requireAuth, async (req, res) => {
  await pool.query('UPDATE operations SET recu_nom=NULL, recu_type=NULL, recu_data=NULL WHERE id=$1', [req.params.id]);
  flash(req, 'Reçu retiré.');
  res.redirect(`/operations/${req.params.id}/edit`);
});

app.get('/operations/:id/edit', requireAuth, async (req, res) => {
  const { rows } = await pool.query(`${OPS_SELECT} WHERE o.id = $1`, [req.params.id]);
  if (!rows[0]) return res.status(404).send('Introuvable');
  const op = rows[0];
  op.date_op = new Date(op.date_op.getTime() - op.date_op.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  // Ticket déjà chargé : on complète les valeurs par défaut manquantes (réglé à la date du ticket, livré).
  if (!op.type_document) {
    const { rows: d } = await pool.query("SELECT resultat->>'type_document' AS t FROM depots WHERE operation_id=$1 AND resultat IS NOT NULL ORDER BY id DESC LIMIT 1", [op.id]);
    if (d[0] && d[0].t) { op.type_document = d[0].t; await pool.query('UPDATE operations SET type_document=$1 WHERE id=$2', [op.type_document, op.id]); }
  }
  // Pas si le règlement a déjà été choisi à la main (« Je ne sais pas » compris).
  if (op.type === 'depense' && ['ticket', 'facturette', 'recu'].includes(op.type_document) && !op.reglement_saisi) {
    if (!op.reglement) op.reglement = 'Réglé';
    if (!op.date_paiement && op.reglement === 'Réglé') op.date_paiement = op.date_op;
    if (!op.livraison && op.type_document === 'ticket') op.livraison = 'Livré';
    await pool.query('UPDATE operations SET reglement=$1, date_paiement=$2, livraison=$3 WHERE id=$4',
      [op.reglement, op.date_paiement || null, op.livraison || null, op.id]);
  }
  const { rows: regs } = await pool.query(
    "SELECT to_char(date_reg, 'YYYY-MM-DD') AS date_reg, montant, paiement FROM reglements WHERE operation_id=$1 ORDER BY date_reg NULLS LAST, id", [op.id]);
  op.reglements = regs;
  op.alertes = conformite(op);
  res.render('operation_form', { op, ...(await refs()) });
});

app.post('/operations/:id', requireAuth, upload.single('justificatif'), async (req, res) => {
  await estimerEuros(req.body);
  const v = opValues(req.body);
  if (!validOp(v)) { flash(req, 'Champs obligatoires manquants ou montant invalide.', 'err'); return res.redirect(`/operations/${req.params.id}/edit`); }
  if (await repasIncomplet(v, req.body)) { flash(req, MSG_REPAS, 'err'); return res.redirect(`/operations/${req.params.id}/edit`); }
  const comp = Number(req.body.compense_avec) || null;
  await pool.query('UPDATE operations SET invites=$1, objet=$2, perso=$4, compense_avec=$5, note_tampon=$6 WHERE id=$3',
    [(req.body.invites || '').trim() || null, (req.body.objet || '').trim() || null, req.params.id, !!req.body.perso,
      comp && comp !== Number(req.params.id) ? comp : null, (req.body.note_tampon || '').trim() || null]);
  // Paiement corrigé à la main alors qu'une mention figurait sur le document : le nouveau paiement est tamponné.
  if (req.body.paiement_tamponner) await pool.query('UPDATE operations SET doc_a_paiement=FALSE WHERE id=$1', [req.params.id]);
  await pool.query(
    `UPDATE operations SET entite_id=$1, date_op=$2, type=$3, categorie_id=$4, libelle=$5, tiers=$6,
       montant_ttc=$7, tva=$8, notes=$9, paiement=$10, carte=$11, livraison=$12, reglement=$13, montant_debite=$14, numero_facture=$15, date_paiement=$16, reglement_saisi=TRUE, updated_at=NOW() WHERE id=$17`, [...v, req.params.id]);
  if (v[5] && v[2] === 'depense') await fournisseurs.lierOperation(req.params.id, v[5]);
  await apprendreCarte(v[10], v[9]);
  await enregistrerReglements(req.params.id, req.body, v[6]);
  if (req.file) {
    await pool.query('UPDATE operations SET justif_nom=$1, justif_type=$2, justif_data=$3, justif_orig=NULL, traduction=NULL WHERE id=$4',
      [req.file.originalname, req.file.mimetype, req.file.buffer, req.params.id]);
  } else if (req.body.suppr_justif) {
    await pool.query('UPDATE operations SET justif_nom=NULL, justif_type=NULL, justif_data=NULL, justif_orig=NULL, traduction=NULL WHERE id=$1', [req.params.id]);
  }
  // Société / moyen de paiement saisis mais absents du document : ajoutés sur le justificatif.
  await enregistrerDevise(req.params.id, req.body);
  // Tampon en arrière-plan : l'enregistrement répond tout de suite.
  tamponner(req.params.id, libPaiement).catch((e) => console.error('Tampon :', e.message));
  flash(req, 'Opération mise à jour.');
  res.redirect('/operations');
});

app.post('/operations/:id/delete', requireAuth, async (req, res) => {
  await pool.query('DELETE FROM operations WHERE id=$1', [req.params.id]);
  flash(req, 'Opération supprimée.');
  res.redirect('/operations');
});

app.get('/operations/:id/justificatif', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT justif_nom, justif_type, justif_data FROM operations WHERE id=$1', [req.params.id]);
  const r = rows[0];
  if (!r || !r.justif_data) return res.status(404).send('Pas de justificatif');
  res.set('Content-Type', r.justif_type || 'application/octet-stream');
  res.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(r.justif_nom)}`);
  res.send(r.justif_data);
});

// ---------- hors compta : cabinet de Jess, Memmi… ----------
// Le document est envoyé par email (boîte « factures », SMTP du même compte), puis retiré du logiciel.
function expediteur() {
  const nodemailer = require('nodemailer');
  const user = process.env.SMTP_USER || process.env.FACTURES_IMAP_USER, pass = process.env.SMTP_PASSWORD || process.env.FACTURES_IMAP_PASSWORD;
  if (!user || !pass) throw new Error("aucun compte d'envoi configuré (boîte factures)");
  return { t: nodemailer.createTransport({ host: process.env.SMTP_HOST || 'smtp.gmail.com', port: Number(process.env.SMTP_PORT) || 465, secure: true, auth: { user, pass } }), user };
}
async function envoyerHors(dest, doc, userId) {
  const { t, user } = expediteur();
  const eur = doc.montant ? `${Number(doc.montant).toLocaleString('fr-FR', { minimumFractionDigits: 2 })} €` : '';
  const quand = doc.date ? String(doc.date).slice(0, 10).split('-').reverse().join('/') : '';
  const resume = [doc.fournisseur, quand, eur].filter(Boolean).join(' — ');
  await t.sendMail({ from: user, to: dest.email, subject: `[${dest.nom}] ${resume || doc.nom}`,
    text: `Document classé « ${dest.nom} » dans la compta (hors de nos sociétés), retiré du logiciel.\n\n${resume}\nFichier : ${doc.nom}\n`,
    attachments: [{ filename: doc.nom, content: doc.data, contentType: doc.mimetype }] });
  await pool.query(`INSERT INTO envois_hors (destination, email, fichier, fournisseur, date_doc, montant, depot_id, operation_id, envoye_par)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [dest.nom, dest.email, doc.nom, doc.fournisseur || null, doc.date || null, doc.montant || null, doc.depot_id || null, doc.operation_id || null, userId]);
}
app.post('/hors-compta/:dest', requireAuth, upload.single('justificatif'), async (req, res) => {
  const { rows: ds } = await pool.query('SELECT * FROM destinations_hors WHERE id=$1', [req.params.dest]);
  const b = req.body || {}, dest = ds[0];
  const retour = b.depot_id ? `/depot/${Number(b.depot_id)}` : `/operations/${Number(b.operation_id)}/edit`;
  if (!dest) return res.redirect(retour);
  try {
    if (b.depot_id) {
      const { rows } = await pool.query('SELECT id, nom, mimetype, data, resultat FROM depots WHERE id=$1', [b.depot_id]);
      const d = rows[0]; if (!d) return res.redirect('/depots');
      const r = d.resultat || {};
      await envoyerHors(dest, { nom: d.nom, mimetype: d.mimetype, data: d.data, fournisseur: r.fournisseur, date: r.date, montant: r.montant_ttc, depot_id: d.id }, req.session.user.id);
      await pool.query("UPDATE depots SET statut='hors', erreur=NULL WHERE id=$1", [d.id]);
      flash(req, `Envoyé à ${dest.email} (${dest.nom}) et retiré du logiciel.`);
      return res.redirect(await prochainDepot(d.id));
    }
    const { rows } = await pool.query('SELECT id, tiers, date_op, montant_ttc, justif_nom, justif_type, COALESCE(justif_orig, justif_data) AS data FROM operations WHERE id=$1', [b.operation_id]);
    const o = rows[0]; if (!o) return res.redirect('/operations');
    if (!o.data) { flash(req, "Cette opération n'a pas de justificatif à envoyer.", 'err'); return res.redirect(retour); }
    await envoyerHors(dest, { nom: o.justif_nom, mimetype: o.justif_type, data: o.data, fournisseur: o.tiers, date: o.date_op.toISOString().slice(0, 10), montant: o.montant_ttc, operation_id: o.id }, req.session.user.id);
    // Ligne bancaire déjà rapprochée : mise de côté (payée par nous pour le compte de l'autre).
    await pool.query('UPDATE lignes SET ignoree=TRUE, operation_id=NULL, hors_destination=$2 WHERE operation_id=$1', [o.id, dest.nom]);
    await pool.query("UPDATE depots SET operation_id=NULL, statut='hors' WHERE operation_id=$1", [o.id]);
    await pool.query('DELETE FROM operations WHERE id=$1', [o.id]);
    flash(req, `Opération n° ${o.id} envoyée à ${dest.email} (${dest.nom}) et retirée du logiciel.`);
    res.redirect('/operations');
  } catch (e) {
    flash(req, `Envoi impossible (${e.message}) : rien n'a été retiré.`, 'err');
    res.redirect(retour);
  }
});
app.post('/admin/destinations', requireAdmin, async (req, res) => {
  const b = req.body || {};
  const ids = [].concat(b.id || []), noms = [].concat(b.nom || []), emails = [].concat(b.email || []);
  for (let i = 0; i < ids.length; i++) {
    if (!noms[i] || !emails[i]) await pool.query('DELETE FROM destinations_hors WHERE id=$1', [ids[i]]);
    else await pool.query('UPDATE destinations_hors SET nom=$1, email=$2 WHERE id=$3', [noms[i].trim(), emails[i].trim(), ids[i]]);
  }
  if (b.nouveau_nom && b.nouveau_email) await pool.query('INSERT INTO destinations_hors (nom, email, ordre) VALUES ($1,$2,99)', [b.nouveau_nom.trim(), b.nouveau_email.trim()]);
  flash(req, 'Destinations enregistrées.');
  res.redirect('/admin#hors');
});

// ---------- relevés à venir ----------
// Pour chaque compte : fin du dernier relevé chargé. Un relevé est « à aller chercher » quand le mois écoulé
// n'est pas couvert (dernier relevé terminé avant le 1er du mois en cours, à 3 jours près).
async function couvertureComptes() {
  // Fin de chaque relevé : la période lue, ou la date d'arrêté du nom de fichier CIC (« … au 2026-11-02.pdf ») si elle est plus tardive.
  const { rows: rels } = await pool.query(`SELECT r.compte_id, GREATEST(r.periode_fin,
      CASE WHEN r.nom ~ 'au \\d{4}-\\d{2}-\\d{2}' THEN substring(r.nom from 'au (\\d{4}-\\d{2}-\\d{2})')::date END) AS fin
    FROM releves r WHERE r.periode_fin IS NOT NULL OR r.nom ~ 'au \\d{4}-\\d{2}-\\d{2}'`);
  const { rows } = await pool.query(`SELECT c.id, c.banque, c.nature, c.numero, c.entite_id, e.nom AS entite
    FROM comptes c LEFT JOIN entites e ON e.id = c.entite_id`);
  const auj = Date.now();
  rows.forEach((c) => {
    const fins = [...new Set(rels.filter((r) => r.compte_id === c.id && r.fin).map((r) => r.fin.getTime()))].sort((a, b) => a - b);
    c.fin = fins.length ? new Date(fins[fins.length - 1]) : null;
    // Rythme du compte : écart habituel entre deux relevés (médiane), un mois par défaut.
    const ecarts = fins.slice(1).map((f, k) => f - fins[k]).filter((x) => x > 10 * 864e5).sort((a, b) => a - b);
    const rythme = ecarts.length ? ecarts[Math.floor(ecarts.length / 2)] : 30.5 * 864e5;
    // Prochain relevé attendu = fin du dernier + rythme ; disponible quelques jours après (5 jours).
    c.prochain = c.fin ? new Date(c.fin.getTime() + rythme) : null;
    c.disponible = c.prochain ? new Date(c.prochain.getTime() + 5 * 864e5) : null;
    c.libelle = `${c.banque === 'AMEX' ? 'Carte AMEX' : c.nature === 'carte' ? 'Carte ' + c.banque : 'Compte ' + c.banque} …${c.numero || '?'}${c.entite ? ' — ' + c.entite : ''}`;
    c.aChercher = !!c.disponible && auj > c.disponible.getTime();
  });
  return rows.filter((c) => c.fin);
}
// Opération pas encore sur un relevé chargé : sa date est après la fin du dernier relevé du compte qui doit la payer.
function releveAVenir(o, comptes) {
  if (o.type !== 'depense' || o.rapprochee || o.note_frais_id || /^Avance CC/.test(o.paiement || '')) return null;
  let cs = comptes.filter((c) => !o.entite_id || c.entite_id === o.entite_id);
  const p = o.paiement || '';
  if (/^AMEX/.test(p)) cs = cs.filter((c) => c.banque === 'AMEX');
  else if (/^CB CIC/.test(p)) cs = cs.filter((c) => c.banque === 'CIC');
  else if (/Banque Pop/i.test(p)) cs = cs.filter((c) => c.banque === 'BPOP');
  else if (/BNP/i.test(p)) cs = cs.filter((c) => c.banque === 'BNP');
  else if (/^Virement/.test(p)) cs = cs.filter((c) => c.nature === 'compte' && (!/CIC/.test(p) || c.banque === 'CIC'));
  // Aucun relevé chargé pour le compte qui paie (ex. Banque Pop / BNP de Memmi) : rien à rapprocher pour l'instant.
  if (!cs.length) return o.entite_id ? { fin: null, compte: null } : null;
  const fin = new Date(Math.max(...cs.map((c) => c.fin.getTime())));
  return new Date(o.date_op) > fin ? { fin, compte: cs.find((c) => c.fin.getTime() === fin.getTime()) } : null;
}

// ---------- notes de frais ----------
// Niveau 1 : la note ↔ le virement de remboursement (ligne de relevé). Niveau 2 : la note ↔ les factures qu'elle rembourse.
async function majFacturesNote(id) {
  await pool.query(`UPDATE operations o SET paiement='Note de frais', reglement='Réglé', reglement_saisi=TRUE,
      date_paiement=COALESCE(o.date_paiement, l.date_op), updated_at=NOW()
    FROM lignes l WHERE l.note_frais_id=$1 AND o.note_frais_id=$1`, [id]);
}
// Crée une note de frais à partir d'un fichier (dépôt de la page Notes de frais, ou détectée dans un dépôt Achats).
async function creerNoteFrais(f, userId) {
  let r = {}, erreur = null;
  try { if (process.env.ANTHROPIC_API_KEY) r = await lireNoteFrais(f.buffer, f.mimetype, f.originalname); } catch (e) { erreur = e.message; }
  const { entites } = await refs();
  if (!r.societe_nom) r.societe_nom = await releves.societeDepuisCarte(r);
  const ent = entites.find((e) => e.nom === r.societe_nom);
  const { rows } = await pool.query(`INSERT INTO notes_frais (entite_id, beneficiaire, date, periode, montant, nom, mimetype, data, lignes, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
  [ent ? ent.id : null, r.beneficiaire || null, r.date || null, r.periode || null, r.montant_total ?? null,
    f.originalname, f.mimetype, f.buffer, JSON.stringify(r.lignes || []), userId]);
  return { id: rows[0].id, erreur };
}

async function etatNotes(where = 'TRUE', params = []) {
  const { rows } = await pool.query(`SELECT n.id, n.entite_id, n.beneficiaire, n.date, n.periode, n.montant, n.nom, n.mimetype, n.lignes, n.notes,
      e.nom AS entite,
      l.id AS ligne_id, l.date_op AS ligne_date, l.montant AS ligne_montant, l.libelle AS ligne_libelle,
      (SELECT COUNT(*)::int FROM operations o WHERE o.note_frais_id = n.id) AS nb_factures,
      (SELECT COALESCE(SUM(o.montant_ttc), 0) FROM operations o WHERE o.note_frais_id = n.id) AS total_factures
    FROM notes_frais n LEFT JOIN entites e ON e.id = n.entite_id
    LEFT JOIN LATERAL (SELECT * FROM lignes WHERE note_frais_id = n.id ORDER BY id LIMIT 1) l ON TRUE
    WHERE ${where} ORDER BY n.date DESC NULLS LAST, n.id DESC`, params);
  return rows;
}

app.get('/notes-frais', requireAuth, async (req, res) => {
  res.render('notes_frais', { notes: await etatNotes(), ...(await refs()) });
});

app.post('/notes-frais', requireAuth, upload.single('fichier'), async (req, res) => {
  const f = req.file;
  if (!f) { flash(req, 'Aucun fichier reçu.', 'err'); return res.redirect('/notes-frais'); }
  if (EXCEL.test(f.originalname)) f.mimetype = /\.xls$/i.test(f.originalname) ? 'application/vnd.ms-excel' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const { id, erreur } = await creerNoteFrais(f, req.session.user.id);
  if (erreur) flash(req, `Lecture automatique impossible (${erreur}) : complétez à la main.`, 'err');
  res.redirect(`/notes-frais/${id}`);
});

// Note de frais sans document (dépense avancée, note jamais remise) : créée depuis les factures qu'elle couvre.
app.post('/notes-frais/manuelle', requireAuth, async (req, res) => {
  const b = req.body || {};
  const ids = String(b.ops || '').split(/[^0-9]+/).map(Number).filter(Boolean);
  const { rows: ops } = await pool.query(`SELECT o.id, o.entite_id, o.date_op::text AS date, o.tiers, o.montant_ttc FROM operations o
    WHERE o.id = ANY($1) AND o.type='depense' ORDER BY o.date_op`, [ids]);
  if (!ops.length || !String(b.beneficiaire || '').trim()) { flash(req, 'Bénéficiaire et n° d\'opération(s) nécessaires.', 'err'); return res.redirect('/notes-frais'); }
  const total = ops.reduce((t, o) => t + Number(o.montant_ttc), 0);
  const { rows } = await pool.query(`INSERT INTO notes_frais (entite_id, beneficiaire, date, montant, lignes, notes, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
  [ops[0].entite_id, String(b.beneficiaire).trim(), ops[ops.length - 1].date, Math.round(total * 100) / 100,
    JSON.stringify(ops.map((o) => ({ date: o.date, fournisseur: o.tiers, montant: Number(o.montant_ttc) }))),
    'Note sans document (non remise par le bénéficiaire).', req.session.user.id]);
  await pool.query(`UPDATE operations SET note_frais_id=$1, paiement='Note de frais', reglement='Non réglé', reglement_saisi=TRUE, updated_at=NOW()
    WHERE id = ANY($2)`, [rows[0].id, ops.map((o) => o.id)]);
  flash(req, `Note de frais n° ${rows[0].id} créée (${ops.length} facture(s)).`);
  res.redirect(`/notes-frais/${rows[0].id}`);
});

app.get('/notes-frais/:id/fichier', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT nom, mimetype, data FROM notes_frais WHERE id=$1', [req.params.id]);
  if (!rows[0] || !rows[0].data) return res.status(404).send('Pas de fichier');
  res.set('Content-Type', rows[0].mimetype || 'application/octet-stream');
  res.set('Content-Disposition', `${EXCEL.test(rows[0].nom) ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(rows[0].nom)}`);
  res.send(rows[0].data);
});

app.get('/notes-frais/:id', requireAuth, async (req, res) => {
  const [n] = await etatNotes('n.id = $1', [req.params.id]);
  if (!n) return res.redirect('/notes-frais');
  // Aperçu d'un fichier Excel : son contenu en tableau.
  let excel = null;
  if (EXCEL.test(n.nom || '')) {
    const { rows } = await pool.query('SELECT data FROM notes_frais WHERE id=$1', [n.id]);
    try { excel = (await excelEnTexte(rows[0].data)).split('\n').map((l) => l.split(' ; ')); } catch (e) { excel = [[`Aperçu impossible : ${e.message}`]]; }
  }
  const montant = Math.abs(Number(n.montant || 0));
  // Niveau 1 : virements candidats (débit du montant de la note, non rapprochés, de 15 jours avant à 120 jours après).
  const { rows: virements } = n.ligne_id ? { rows: [] } : await pool.query(`SELECT l.id, l.date_op, l.libelle, l.montant, c.banque, c.numero, e.nom AS entite
    FROM lignes l JOIN comptes c ON c.id = l.compte_id LEFT JOIN entites e ON e.id = c.entite_id
    WHERE l.montant < 0 AND l.operation_id IS NULL AND l.note_frais_id IS NULL AND l.total_carte IS NULL AND NOT l.ignoree
      AND (($1::numeric > 0 AND ABS(ABS(l.montant) - $1) < 0.01) OR l.libelle ~* '(NDF|NOTE DE FRAIS|FRAIS)' OR ($2::text <> '' AND l.libelle ILIKE '%' || $2 || '%'))
      AND ($3::date IS NULL OR l.date_op BETWEEN $3::date - 15 AND $3::date + 120)
    ORDER BY (ABS(ABS(l.montant) - $1) < 0.01) DESC, l.date_op LIMIT 30`,
  [montant, (n.beneficiaire || '').split(/\s+/).pop() || '', n.date]);
  // Niveau 2 : factures liées, et factures candidates (dépenses non rapprochées, payées « Autre » ou inconnu, autour de la période).
  const { rows: factures } = await pool.query(`${OPS_SELECT} WHERE o.note_frais_id = $1 ORDER BY o.date_op`, [n.id]);
  const { rows: candidates } = await pool.query(`${OPS_SELECT}
    WHERE o.type = 'depense' AND o.note_frais_id IS NULL AND NOT EXISTS (SELECT 1 FROM lignes x WHERE x.operation_id = o.id)
      AND COALESCE(o.paiement, 'Autre') IN ('Autre', 'Note de frais') AND ($1::int IS NULL OR o.entite_id IS NULL OR o.entite_id = $1)
      AND ($2::date IS NULL OR o.date_op BETWEEN $2::date - 120 AND $2::date + 15)
    ORDER BY o.date_op DESC LIMIT 60`, [n.entite_id, n.date]);
  // Lignes lues dans la note : pour chacune, les factures du même montant (toutes sociétés, ±60 jours),
  // le même fournisseur en premier ; la meilleure est cochée d'avance.
  const lues = [];
  const utilisees = new Set();
  for (const x of n.lignes || []) {
    const m = Math.abs(Number(x.montant || 0));
    // Ligne déjà couverte par une facture rattachée (même montant) : affichée comme rapprochée.
    const lie = factures.find((o) => !utilisees.has(o.id) && Math.abs(Number(o.montant_ttc) - m) < 0.01);
    if (lie) { utilisees.add(lie.id); lues.push({ ...x, lie, ops: [] }); continue; }
    const ref = x.date || (n.date ? n.date.toISOString().slice(0, 10) : null);
    const { rows: ops } = m ? await pool.query(`${OPS_SELECT}
      WHERE o.type = 'depense' AND o.note_frais_id IS NULL AND NOT EXISTS (SELECT 1 FROM lignes x WHERE x.operation_id = o.id)
        AND ABS(o.montant_ttc - $1) < 0.01 AND ($2::date IS NULL OR ABS(o.date_op - $2::date) <= 60)
      ORDER BY ABS(o.date_op - COALESCE($2::date, o.date_op)) LIMIT 10`, [m, ref]) : { rows: [] };
    const k = fournisseurs.cle(x.fournisseur || x.libelle || '');
    ops.sort((a, b) => (fournisseurs.cle(b.tiers || '') === k) - (fournisseurs.cle(a.tiers || '') === k));
    lues.push({ ...x, ops });
  }
  const preselect = new Set(lues.filter((x) => x.ops.length).map((x) => x.ops[0].id));
  const dejaProposees = new Set(lues.flatMap((x) => x.ops.map((o) => o.id)));
  candidates.splice(0, candidates.length, ...candidates.filter((o) => !dejaProposees.has(o.id)));
  res.render('note_frais', { n, excel, virements, factures, candidates, lues, preselect, ...(await refs()) });
});

app.post('/notes-frais/:id', requireAuth, async (req, res) => {
  const b = req.body || {};
  await pool.query('UPDATE notes_frais SET entite_id=$1, beneficiaire=$2, date=$3, periode=$4, montant=$5, notes=$6 WHERE id=$7',
    [Number(b.entite_id) || null, (b.beneficiaire || '').trim() || null, b.date || null, (b.periode || '').trim() || null,
      b.montant ? toNum(b.montant) : null, (b.notes || '').trim() || null, req.params.id]);
  flash(req, 'Note de frais enregistrée.');
  res.redirect(`/notes-frais/${req.params.id}`);
});

app.post('/notes-frais/:id/paiement', requireAuth, async (req, res) => {
  const ligne = Number((req.body || {}).ligne_id);
  if (ligne) {
    await pool.query('UPDATE lignes SET note_frais_id=NULL WHERE note_frais_id=$1', [req.params.id]);
    await pool.query('UPDATE lignes SET note_frais_id=$1 WHERE id=$2 AND operation_id IS NULL', [req.params.id, ligne]);
    // La société qui rembourse est celle du compte débité.
    await pool.query(`UPDATE notes_frais n SET entite_id = c.entite_id FROM lignes l JOIN comptes c ON c.id = l.compte_id
      WHERE l.id = $2 AND n.id = $1 AND c.entite_id IS NOT NULL`, [req.params.id, ligne]);
    await majFacturesNote(req.params.id);
    flash(req, 'Remboursement rapproché.');
  }
  res.redirect((req.body || {}).retour === 'releves' ? '/rapprochement' : `/notes-frais/${req.params.id}`);
});

app.post('/notes-frais/:id/paiement/defaire', requireAuth, async (req, res) => {
  await pool.query('UPDATE lignes SET note_frais_id=NULL WHERE note_frais_id=$1', [req.params.id]);
  res.redirect((req.body || {}).retour === 'releves' ? '/rapprochement' : `/notes-frais/${req.params.id}`);
});

app.post('/notes-frais/:id/factures', requireAuth, async (req, res) => {
  const ids = [].concat((req.body || {}).op || []).map(Number).filter(Boolean);
  if (ids.length) {
    await pool.query(`UPDATE operations SET note_frais_id=$1, paiement='Note de frais', updated_at=NOW() WHERE id = ANY($2)`, [req.params.id, ids]);
    await majFacturesNote(req.params.id);
    flash(req, `${ids.length} facture(s) rattachée(s) à la note.`);
  }
  res.redirect(`/notes-frais/${req.params.id}`);
});

app.post('/notes-frais/:id/factures/:op/retirer', requireAuth, async (req, res) => {
  await pool.query("UPDATE operations SET note_frais_id=NULL, paiement=CASE WHEN paiement='Note de frais' THEN NULL ELSE paiement END WHERE id=$1 AND note_frais_id=$2", [req.params.op, req.params.id]);
  res.redirect(`/notes-frais/${req.params.id}`);
});

app.post('/notes-frais/:id/supprimer', requireAuth, async (req, res) => {
  await pool.query("UPDATE operations SET paiement=NULL WHERE note_frais_id=$1 AND paiement='Note de frais'", [req.params.id]);
  await pool.query('DELETE FROM notes_frais WHERE id=$1', [req.params.id]);
  flash(req, 'Note de frais supprimée (les factures et le virement sont conservés, sans lien).');
  res.redirect('/notes-frais');
});

// ---------- rapprochement ----------
app.get('/rapprochement', requireAuth, async (req, res) => {
  const comptes = await listeComptes();
  if (!comptes.length) return res.render('rapprochement', { comptes, compte: null, lignes: [], releves: [], filtre: 'a_faire', ...(await refs()) });
  // Filtre par société : seuls les comptes de cette société sont proposés.
  const societe = req.query.societe || '';
  const visibles = societe ? comptes.filter((c) => String(c.entite_id || '') === (societe === 'aucune' ? '' : societe)) : comptes;
  // « Tous les comptes » : les lignes de tous les comptes visibles, avec une colonne Compte.
  // Dernier compte choisi gardé en mémoire (session) quand on revient sur la page sans en préciser.
  if (req.query.compte) req.session.releveCompte = String(req.query.compte);
  const compteDemande = req.query.compte || req.session.releveCompte;
  const tous = compteDemande === 'tous';
  const compte = tous ? { id: 'tous', tous: true, libelle: 'Tous les comptes', entite_id: -1, nb_ecarts: 0 }
    : visibles.find((c) => String(c.id) === String(compteDemande)) || visibles.find((c) => c.a_rapprocher) || visibles[0];
  if (!compte) return res.redirect('/rapprochement');
  const idsComptes = tous ? visibles.map((c) => c.id) : [compte.id];
  const parId = Object.fromEntries(comptes.map((c) => [c.id, c]));
  // Filtre de statut : à rapprocher (par défaut), rapproché, rapprochement non nécessaire, toutes, incohérences.
  const filtre = ['tout', 'ecarts', 'rapproche', 'non_necessaire', 'session', 'rien', 'revenu', 'remuneration'].includes(req.query.filtre) ? req.query.filtre : 'a_faire';
  const moisFiltre = /^\d{4}-\d{2}$/.test(req.query.mois || '') ? req.query.mois : '';
  // Statut d'une ligne : non nécessaire = ignorée, ou couverte par une écriture automatique sans justificatif
  // (rien à faire, session annuelle, encaissement automatique) ; rapproché = opération ou relevé de carte ; sinon à rapprocher.
  const { rows: lignes } = await pool.query(`
    SELECT * FROM (
      SELECT l.*, o.libelle AS op_libelle, o.tiers AS op_tiers, o.date_op AS op_date, o.justif_nom AS op_justif,
        o.entite_id AS op_entite_id, o.paiement AS op_paiement,
        nfl.beneficiaire AS ndf_benef, nfl.montant AS ndf_montant,
        r.periode_debut AS rc_debut, r.periode_fin AS rc_fin,
        (SELECT COUNT(*) FROM lignes x WHERE x.releve_id = r.id)::int AS rc_nb,
        -- Fournisseur « session annuelle » ou « rien à faire » : statut propre, hors des lignes à rapprocher.
        CASE WHEN l.ignoree AND l.montant > 0 AND l.libelle ~* 'PRELEVEMENT AUTOMATIQUE ENREGISTRE' THEN 'reglement_carte'
             WHEN l.libelle ~* 'REMUNERATION' AND l.montant < 0 AND (o.id IS NULL OR o.justif_data IS NULL) THEN 'remuneration'
             WHEN (l.intergroup AND l.operation_id IS NULL) OR l.ignoree THEN 'non_necessaire'
             WHEN o.notes LIKE 'Encaissement automatique%' AND o.justif_data IS NULL THEN 'revenu'
             WHEN f.mode IN ('session', 'rien') AND (o.id IS NULL OR o.justif_data IS NULL) THEN f.mode
             WHEN o.id IS NOT NULL AND o.justif_data IS NULL AND (o.justif_attendu
               OR o.notes LIKE 'Écriture automatique%' OR o.notes LIKE 'Encaissement automatique%') THEN 'non_necessaire'
             WHEN l.operation_id IS NOT NULL OR l.releve_carte_id IS NOT NULL OR l.note_frais_id IS NOT NULL THEN 'rapproche'
             ELSE 'a_rapprocher' END AS statut
      FROM lignes l
      LEFT JOIN operations o ON o.id = l.operation_id
      LEFT JOIN releves r ON r.id = l.releve_carte_id
      LEFT JOIN notes_frais nfl ON nfl.id = l.note_frais_id
      LEFT JOIN fournisseurs f ON f.id = l.fournisseur_id
      WHERE l.compte_id = ANY($1) AND ($2 = '' OR to_char(l.date_op, 'YYYY-MM') = $2) AND NOT hors_exercice(l.compte_id, l.date_op)
    ) x
    WHERE ${filtre === 'a_faire' ? "statut = 'a_rapprocher'" : filtre === 'rapproche' ? "statut = 'rapproche'"
      : filtre === 'non_necessaire' ? "statut IN ('non_necessaire', 'reglement_carte')"
      : ['session', 'rien', 'revenu', 'remuneration'].includes(filtre) ? `statut = '${filtre}'` : filtre === 'ecarts' ? 'operation_id IS NOT NULL AND NOT ecart_accepte' : 'TRUE'}
    ORDER BY date_op DESC, id DESC`, [idsComptes, moisFiltre]);
  const { rows: moisDispo } = await pool.query(`SELECT DISTINCT to_char(date_op, 'YYYY-MM') AS m FROM lignes WHERE compte_id = ANY($1) AND NOT hors_exercice(compte_id, date_op) ORDER BY m DESC`, [idsComptes]);
  const nomsEntites = Object.fromEntries((await refs()).entites.map((e) => [e.id, e.nom]));
  // Notes de frais pas encore remboursées : proposées pour les virements du même montant (ou libellé « NDF »).
  const { rows: notesOuvertes } = await pool.query(`SELECT n.id, n.beneficiaire, n.montant, n.date FROM notes_frais n
    WHERE NOT EXISTS (SELECT 1 FROM lignes x WHERE x.note_frais_id = n.id) ORDER BY n.date DESC NULLS LAST`);
  for (const l of lignes) {
    const cpt = parId[l.compte_id] || {};
    if (!l.operation_id && !l.note_frais_id && !l.total_carte && !l.ignoree && Number(l.montant) < 0) {
      l.notesCands = notesOuvertes.filter((n) => (n.montant !== null && Math.abs(Math.abs(Number(n.montant)) - Math.abs(Number(l.montant))) < 0.01)
        || /\bNDF\b|NOTE DE FRAIS/i.test(l.libelle));
    }
    l.compte_lib = `${cpt.nature === 'carte' ? (cpt.banque === 'AMEX' ? 'AMEX' : 'Carte ' + cpt.banque) : cpt.banque} …${cpt.numero || '?'}`;
    if (!l.operation_id && !l.note_frais_id && !l.total_carte && !l.ignoree) {
      // Suggestions (même montant, ±45 jours), y compris celles dont la société ou le paiement saisis diffèrent.
      const ctx = { ...l, nature: cpt.nature, banque: cpt.banque, entite_id: cpt.entite_id };
      l.suggestions = (await releves.candidats(ctx, 45, false)).map((o) => ({ ...o, ecarts: releves.ecarts({ ...o, ligne_libelle: l.libelle }, cpt, nomsEntites) }))
        .sort((x, y) => x.ecarts.length - y.ecarts.length || x.ecart - y.ecart);
    } else if (l.operation_id && !l.ecart_accepte) {
      l.ecarts = releves.ecarts({ entite_id: l.op_entite_id, paiement: l.op_paiement, ligne_libelle: l.libelle }, cpt, nomsEntites);
    }
  }
  const { rows: rels } = await pool.query(
    `SELECT r.id, r.nom, r.periode_debut, r.periode_fin, r.created_at, r.compte_id, r.ecart_soldes,
       (SELECT COUNT(*) FROM lignes WHERE releve_id = r.id)::int AS nb,
       (SELECT COALESCE(SUM(montant),0) FROM lignes WHERE releve_id = r.id) AS total
     FROM releves r WHERE r.compte_id = ANY($1) ORDER BY r.periode_debut DESC NULLS LAST, r.id DESC`, [idsComptes]);
  rels.forEach((r) => { r.compte = parId[r.compte_id] ? parId[r.compte_id].libelle : ''; });
  const lignesAffichees = filtre === 'ecarts' ? lignes.filter((l) => l.ecarts && l.ecarts.length) : lignes;
  // Couverture : pour chaque compte, mois couverts par un relevé chargé (plus de la moitié du mois), du premier relevé au mois dernier.
  const { rows: per } = await pool.query('SELECT id, compte_id, periode_debut, periode_fin FROM releves WHERE periode_debut IS NOT NULL AND periode_fin IS NOT NULL');
  const jour = 86400000, auj = new Date();
  const finMois = new Date(Date.UTC(auj.getUTCFullYear(), auj.getUTCMonth(), 0));
  let debutMois = per.length ? new Date(Math.min(...per.map((p) => p.periode_debut.getTime()))) : finMois;
  debutMois = new Date(Date.UTC(debutMois.getUTCFullYear(), debutMois.getUTCMonth(), 1));
  const mois = [];
  for (let d = new Date(debutMois); d <= finMois; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) mois.push(d);
  const couverture = comptes.map((c) => {
    const ps = per.filter((p) => p.compte_id === c.id);
    const etat = mois.map((m) => {
      const fin = new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 0));
      const nbJours = Math.round((fin - m) / jour) + 1;
      let couverts = 0;
      for (let t = m.getTime(); t <= fin.getTime(); t += jour) {
        if (ps.some((p) => p.periode_debut.getTime() <= t && t <= p.periode_fin.getTime())) couverts++;
      }
      return couverts * 2 > nbJours ? 'ok' : couverts ? 'partiel' : 'manque';
    });
    // Relevé qui couvre le plus de jours de chaque mois : ouvert d'un clic sur la case.
    const pdf = mois.map((m) => {
      const fin = new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 0)).getTime();
      let meilleur = null, max = 0;
      for (const p of ps) {
        const n = Math.min(fin, p.periode_fin.getTime()) - Math.max(m.getTime(), p.periode_debut.getTime());
        if (n >= 0 && n + 1 > max) { max = n + 1; meilleur = p.id; }
      }
      return meilleur;
    });
    // Avant le premier relevé de ce compte : sans objet (compte peut-être ouvert plus tard).
    const premier = ps.length ? Math.min(...ps.map((p) => p.periode_debut.getTime())) : Infinity;
    return { ...c, pdf, etat: etat.map((e, i) => (mois[i].getTime() + 31 * jour < premier && e === 'manque' ? 'avant' : e)) };
  });
  // Nombre d'incohérences par compte (pour les onglets).
  for (const c of comptes) {
    const { rows: rr } = await pool.query(`SELECT o.entite_id, o.paiement FROM lignes l JOIN operations o ON o.id = l.operation_id
      WHERE l.compte_id = $1 AND NOT l.ecart_accepte`, [c.id]);
    c.nb_ecarts = rr.filter((o) => releves.ecarts(o, c, nomsEntites).length).length;
  }
  if (tous) compte.nb_ecarts = visibles.reduce((n, c) => n + (c.nb_ecarts || 0), 0);
  res.render('rapprochement', { aChercher: (await couvertureComptes()).filter((c) => c.aChercher), visibles, societe, mois, couverture, moisFiltre, moisDispo: moisDispo.map((x) => x.m), comptes, compte, lignes: lignesAffichees, releves: rels, filtre, ...(await refs()) });
});

app.post('/rapprochement/auto', requireAuth, async (req, res) => {
  const n = await releves.rapprocher();
  flash(req, `${n} rapprochement(s) automatique(s) effectué(s).`);
  res.redirect(`/rapprochement?compte=${(req.body || {}).compte === 'tous' ? 'tous' : Number((req.body || {}).compte) || ''}`);
});

app.post('/lignes/:id/associer', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT compte_id FROM lignes WHERE id=$1', [req.params.id]);
  try {
    await pool.query('UPDATE lignes SET operation_id=$1 WHERE id=$2', [Number(req.body.operation_id), req.params.id]);
    await releves.majDevises();
    // Montant différent (facture en devise, frais…) : le montant débité est celui du relevé.
    await pool.query(`UPDATE operations o SET montant_debite = ABS(l.montant) FROM lignes l WHERE l.id=$1 AND o.id=l.operation_id
      AND o.montant_debite IS NULL AND ABS(o.montant_ttc - ABS(l.montant)) > 0.01`, [req.params.id]);
    // Rapprochée avec la banque : réglée (statut inconnu ou non réglé), à la date du relevé.
    await pool.query(`UPDATE operations o SET reglement='Réglé', date_paiement=COALESCE(o.date_paiement, l.date_op), updated_at=NOW()
      FROM lignes l WHERE l.id=$1 AND o.id=l.operation_id AND (o.reglement IS NULL OR o.reglement='Non réglé')`, [req.params.id]);
    if (req.body.corriger) await releves.corrigerDepuisLigne(req.params.id);
    await releves.attribuerSocietes();
    flash(req, req.body.corriger ? 'Ligne rapprochée et opération corrigée.' : 'Ligne rapprochée.');
  } catch (e) {
    flash(req, 'Cette opération est déjà rapprochée d\'une autre ligne.', 'err');
  }
  res.redirect(`/rapprochement?compte=${rows[0] ? rows[0].compte_id : ''}`);
});

app.post('/lignes/:id/corriger', requireAuth, async (req, res) => {
  await releves.corrigerDepuisLigne(req.params.id);
  const { rows } = await pool.query('SELECT compte_id FROM lignes WHERE id=$1', [req.params.id]);
  flash(req, 'Opération corrigée d\'après le relevé.');
  res.redirect(`/rapprochement?compte=${rows[0] ? rows[0].compte_id : ''}&filtre=${req.body.filtre || 'tout'}`);
});

app.post('/lignes/:id/garder', requireAuth, async (req, res) => {
  const { rows } = await pool.query('UPDATE lignes SET ecart_accepte=TRUE WHERE id=$1 RETURNING compte_id', [req.params.id]);
  flash(req, 'Saisie conservée telle quelle.');
  res.redirect(`/rapprochement?compte=${rows[0] ? rows[0].compte_id : ''}&filtre=${req.body.filtre || 'tout'}`);
});

app.post('/lignes/:id/defaire', requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    'UPDATE lignes SET operation_id=NULL, releve_carte_id=NULL, ignoree=FALSE, ecart_accepte=FALSE WHERE id=$1 RETURNING compte_id', [req.params.id]);
  flash(req, 'Rapprochement annulé.');
  res.redirect(`/rapprochement?compte=${rows[0] ? rows[0].compte_id : ''}&filtre=tout`);
});

// « C'est une facture intergroup » : la ligne redevient à rapprocher (et n'est plus reclassée automatiquement).
app.post('/lignes/:id/intergroup/non', requireAuth, async (req, res) => {
  const { rows } = await pool.query('UPDATE lignes SET intergroup=FALSE, intergroup_refuse=TRUE WHERE id=$1 RETURNING compte_id', [req.params.id]);
  res.redirect(`/rapprochement?compte=${(req.body || {}).compte === 'tous' ? 'tous' : rows[0] ? rows[0].compte_id : ''}`);
});

app.post('/lignes/:id/ignorer', requireAuth, async (req, res) => {
  const { rows } = await pool.query('UPDATE lignes SET ignoree=TRUE WHERE id=$1 RETURNING compte_id', [req.params.id]);
  res.redirect(`/rapprochement?compte=${rows[0] ? rows[0].compte_id : ''}`);
});

// Crée les écritures pour les lignes cochées (sans ticket ni facture : frais, virements, prélèvements…).
app.post('/lignes/creer', requireAuth, async (req, res) => {
  const ids = [].concat(req.body.ligne || []).map(Number).filter(Boolean);
  let n = 0;
  let compteId = Number(req.body.compte) || null;
  for (const id of ids) {
    const { rows } = await pool.query(
      `SELECT l.*, c.entite_id, c.nature, c.banque FROM lignes l JOIN comptes c ON c.id = l.compte_id
       WHERE l.id=$1 AND l.operation_id IS NULL AND l.total_carte IS NULL`, [id]);
    const l = rows[0];
    if (!l || !l.entite_id) continue;
    const cat = l.categorie ? (await pool.query('SELECT id FROM categories WHERE nom=$1', [l.categorie])).rows[0] : null;
    const paiement = releves.paiementAttendu(l);
    const op = await pool.query(
      `INSERT INTO operations (entite_id, date_op, type, categorie_id, libelle, montant_ttc, tva, paiement, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,0,$7,$8) RETURNING id`,
      [l.entite_id, l.date_op, Number(l.montant) < 0 ? 'depense' : 'recette', cat ? cat.id : null, l.libelle,
        Math.abs(Number(l.montant)), paiement, req.session.user.id]);
    await pool.query('UPDATE lignes SET operation_id=$1 WHERE id=$2', [op.rows[0].id, id]);
    if (l.fournisseur_id) {
      await pool.query(`UPDATE operations SET fournisseur_id=$1, tiers=COALESCE(tiers, (SELECT nom FROM fournisseurs WHERE id=$1)) WHERE id=$2`,
        [l.fournisseur_id, op.rows[0].id]);
    }
    n++;
  }
  flash(req, n ? `${n} écriture(s) créée(s).` : 'Aucune écriture créée (société du compte à préciser ?).', n ? 'ok' : 'err');
  res.redirect(`/rapprochement?compte=${compteId || ''}`);
});

app.post('/comptes/:id', requireAuth, async (req, res) => {
  const entite = Number(req.body.entite_id) || null;
  await pool.query('UPDATE comptes SET entite_id=$1 WHERE id=$2', [entite, req.params.id]);
  // Opérations créées depuis les lignes de ce compte, sans justificatif (rien à faire, session annuelle, écriture créée
  // depuis le relevé) : elles prennent la société titulaire du compte.
  if (entite) {
    const { rowCount } = await pool.query(`UPDATE operations o SET entite_id=$1, updated_at=NOW()
      FROM lignes l WHERE l.operation_id = o.id AND l.compte_id = $2 AND o.justif_data IS NULL AND o.entite_id IS DISTINCT FROM $1`,
      [entite, req.params.id]);
    if (rowCount) flash(req, `${rowCount} opération(s) créée(s) depuis ce relevé passée(s) à la nouvelle société.`);
  }
  await releves.rapprocher();
  res.redirect(req.body.retour === 'admin' ? '/admin#comptes' : `/rapprochement?compte=${req.params.id}`);
});

app.get('/releves/:id/fichier', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT nom, mimetype, data FROM releves WHERE id=$1', [req.params.id]);
  if (!rows[0]) return res.status(404).send('Introuvable');
  res.set('Content-Type', rows[0].mimetype);
  res.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(rows[0].nom)}`);
  res.send(rows[0].data);
});

app.post('/releves/:id/relire', requireAuth, async (req, res) => {
  const lot = await relireReleve(req.params.id, req.session.user.id);
  res.redirect(lot ? `/lot/${lot}` : '/rapprochement');
});

// Relevés de compte à relire : écart avec les soldes, soldes non lus, page illisible.
const SQL_INCOMPLETS = `SELECT r.id, r.nom, r.compte_id, r.periode_debut, r.periode_fin, r.solde_debut, r.solde_fin, r.ecart_soldes,
    (SELECT COUNT(*) FROM lignes l WHERE l.releve_id = r.id)::int AS nb, lo.erreur
  FROM releves r JOIN comptes c ON c.id = r.compte_id LEFT JOIN lots lo ON lo.id = r.lot_id
  WHERE r.periode_debut IS NOT NULL AND r.data IS NOT NULL AND c.nature <> 'carte'
    AND (r.ecart_soldes IS NOT NULL OR r.solde_fin IS NULL OR r.solde_debut IS NULL OR lo.erreur LIKE 'Lecture impossible%')`;
// Tickets de caisse en attente de rapprochement, sans mention manuscrite (société, paiement, invités).
app.get('/admin/tickets-sans-mention', requireAdmin, async (req, res) => {
  const { rows } = await pool.query(`SELECT o.id, o.date_op::text AS date, o.tiers, o.libelle, c.nom AS categorie, o.montant_ttc, e.nom AS entite,
      o.paiement, o.invites, o.objet, o.note_tampon, o.notes
    FROM operations o LEFT JOIN categories c ON c.id = o.categorie_id LEFT JOIN entites e ON e.id = o.entite_id
    WHERE o.type = 'depense' AND o.type_document = 'ticket' AND NOT o.perso AND o.note_frais_id IS NULL AND o.compense_avec IS NULL
      AND COALESCE(o.paiement, '') NOT IN ('Avance CC', 'Note de frais')
      AND NOT EXISTS (SELECT 1 FROM lignes x WHERE x.operation_id = o.id)
      AND NOT COALESCE(o.doc_a_societe, FALSE) AND NOT COALESCE(o.doc_a_paiement, FALSE) AND NOT COALESCE(o.doc_a_invites, FALSE)
    ORDER BY o.date_op`);
  res.json(rows);
});
// Applique « Réglé, Avance CC, LMF » et la mention donnée (repas : invités/objet ; autres : note sur le ticket).
app.post('/admin/tickets-avance-cc', requireAdmin, async (req, res) => {
  const b = req.body || {};
  const ids = (k) => String(b[k] || '').split(/[^0-9]+/).map(Number).filter(Boolean);
  const lmf = (await pool.query("SELECT id FROM entites WHERE nom='LMF'")).rows[0].id;
  const base = `entite_id=$2, paiement='Avance CC', reglement='Réglé', reglement_saisi=TRUE, date_paiement=COALESCE(date_paiement, date_op), updated_at=NOW()`;
  const r1 = await pool.query(`UPDATE operations SET ${base}, invites=$3, objet=$4 WHERE id = ANY($1)`, [ids('repas'), lmf, b.invites, b.objet]);
  const r2 = await pool.query(`UPDATE operations SET ${base}, note_tampon=$3 WHERE id = ANY($1)`, [ids('courses'), lmf, b.note]);
  for (const id of [...ids('repas'), ...ids('courses')]) await tamponner(id, libPaiement);
  res.json({ repas: r1.rowCount, courses: r2.rowCount });
});
// Tickets déjà enregistrés : détection de la langue et traduction (en arrière-plan, un par un).
let traductionEnCours = false;
app.post('/admin/tickets/traduire', requireAdmin, async (req, res) => {
  const { rows } = await pool.query("SELECT id FROM operations WHERE type_document='ticket' AND traduction IS NULL AND justif_data IS NOT NULL ORDER BY id");
  res.json({ a_traiter: rows.length, deja_en_cours: traductionEnCours });
  if (traductionEnCours) return;
  traductionEnCours = true;
  try { for (const r of rows) await tamponner(r.id, libPaiement, { attendre: true }); } finally { traductionEnCours = false; }
});
app.get('/admin/tickets/traduits', requireAdmin, async (req, res) => res.json((await pool.query(
  "SELECT id, tiers, date_op::text AS date FROM operations WHERE COALESCE(traduction, '') <> '' ORDER BY id")).rows));
// Opérations déjà enregistrées : devise et traduction relues sur le justificatif (montant en devise → euros).
app.post('/admin/operations/devises', requireAdmin, async (req, res) => {
  const ids = String((req.body || {}).ids || '').split(/[^0-9]+/).map(Number).filter(Boolean);
  res.json({ en_cours: ids.length }); // traitement en arrière-plan (plusieurs secondes par document)
  const out = [];
  for (const id of ids) {
    const { rows } = await pool.query(`SELECT o.id, o.date_op::text AS date, COALESCE(o.justif_orig, o.justif_data) AS doc,
        COALESCE(CASE WHEN o.justif_orig IS NOT NULL THEN o.justif_orig_type END, o.justif_type) AS type, o.montant_ttc,
        EXISTS (SELECT 1 FROM lignes l WHERE l.operation_id = o.id) AS rapprochee FROM operations o WHERE o.id=$1`, [id]);
    const o = rows[0];
    if (!o || !o.doc) { out.push({ id, erreur: 'pas de justificatif' }); continue; }
    try {
      const r = await require('./analyse').lireDevise(o.doc, o.type);
      if (r.devise !== 'EUR') {
        const md = r.total || Number(o.montant_ttc);
        const c = await coursEnEuros(r.devise, o.date);
        await pool.query(`UPDATE operations SET devise=$2, montant_devise=$3, tva=0,
            montant_ttc = CASE WHEN $5 THEN montant_ttc ELSE COALESCE($4, montant_ttc) END, updated_at=NOW() WHERE id=$1`,
          [id, r.devise, md, c ? Math.round(md * c.cours * 100) / 100 : null, o.rapprochee]);
      }
      await pool.query('UPDATE operations SET traduction=$2 WHERE id=$1', [id, r.traduction || '']);
      await tamponner(id, libPaiement, { attendre: true });
      out.push({ id, devise: r.devise, total: r.total, traduit: !!r.traduction });
    } catch (e) { out.push({ id, erreur: e.message }); }
  }
  await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('devises_resultat', $1) ON CONFLICT (cle) DO UPDATE SET valeur=$1", [JSON.stringify(out)]);
});
app.get('/admin/operations/devises', requireAdmin, async (req, res) => {
  const { rows } = await pool.query("SELECT valeur FROM app_config WHERE cle='devises_resultat'");
  res.type('json').send(rows[0] ? rows[0].valeur : '[]');
});

app.get('/admin/releves/incomplets', requireAdmin, async (req, res) => res.json((await pool.query(SQL_INCOMPLETS + ' ORDER BY r.id')).rows));
app.post('/admin/releves/relire-incomplets', requireAdmin, async (req, res) => {
  const ids = [].concat((req.body || {}).id || []).map(Number).filter(Boolean);
  const { rows } = await pool.query(SQL_INCOMPLETS + (ids.length ? ' AND r.id = ANY($1)' : ''), ids.length ? [ids] : []);
  const lots = [];
  for (const r of rows) lots.push(await relireReleve(r.id, req.session.user.id));
  res.json({ relus: rows.map((r) => r.id), lots });
});

app.post('/releves/:id/supprimer', requireAuth, async (req, res) => {
  const { rows } = await pool.query('DELETE FROM releves WHERE id=$1 RETURNING compte_id', [req.params.id]);
  flash(req, 'Relevé et ses lignes supprimés.');
  res.redirect(`/rapprochement?compte=${rows[0] ? rows[0].compte_id : ''}`);
});

// ---------- fournisseurs ----------
app.get('/fournisseurs', requireAuth, async (req, res) => {
  await pool.query(`UPDATE fournisseurs f SET automatise = TRUE
    FROM depots d JOIN lots l ON l.id = d.lot_id AND l.source = 'email' JOIN operations o ON o.id = d.operation_id
    WHERE o.fournisseur_id = f.id AND NOT f.automatise AND NOT f.modifie_main`);
  const { rows } = await pool.query(`
    WITH mvts AS (
      SELECT fournisseur_id, date_op, ABS(montant) AS m, id AS ligne_id, operation_id
        FROM lignes WHERE fournisseur_id IS NOT NULL AND total_carte IS NULL AND NOT ignoree AND montant < 0
      UNION ALL
      SELECT o.fournisseur_id, o.date_op, o.montant_ttc, NULL, o.id
        FROM operations o WHERE o.fournisseur_id IS NOT NULL AND o.type = 'depense'
          AND NOT EXISTS (SELECT 1 FROM lignes x WHERE x.operation_id = o.id)
    )
    SELECT f.*,
      COUNT(m.date_op)::int AS nb,
      COUNT(DISTINCT date_trunc('month', m.date_op))::int AS mois,
      COALESCE(SUM(m.m), 0) AS total,
      MAX(m.date_op) AS dernier,
      -- débits du relevé sans facture jointe
      COUNT(m.ligne_id) FILTER (WHERE m.operation_id IS NULL
        OR NOT EXISTS (SELECT 1 FROM operations o WHERE o.id = m.operation_id AND o.justif_nom IS NOT NULL))::int AS manquantes,
      (SELECT string_agg(DISTINCT e.nom, ', ') FROM lignes l JOIN comptes c ON c.id = l.compte_id JOIN entites e ON e.id = c.entite_id
        WHERE l.fournisseur_id = f.id) AS societes
    FROM fournisseurs f LEFT JOIN mvts m ON m.fournisseur_id = f.id
    GROUP BY f.id
    HAVING COUNT(m.date_op) > 0
    ORDER BY COALESCE(SUM(m.m), 0) DESC`);
  for (const f of rows) {
    // Récurrent si l'utilisateur l'a dit, ou constaté sur plusieurs mois, ou d'après l'analyse.
    f.recurrent = f.modifie_main ? f.type === 'recurrent' : (f.mois >= 2 || f.type === 'recurrent');
  }
  const groupes = {
    enLigne: rows.filter((f) => f.recurrent && f.en_ligne),
    recurrents: rows.filter((f) => f.recurrent && !f.en_ligne),
    ponctuelsEnLigne: rows.filter((f) => !f.recurrent && f.en_ligne),
    ponctuels: rows.filter((f) => !f.recurrent && !f.en_ligne),
  };
  const { rows: att } = await pool.query(
    `SELECT (SELECT COUNT(*) FROM lignes WHERE NOT fournisseur_vu)::int AS lignes,
            (SELECT COUNT(*) FROM fournisseurs WHERE classe_le IS NULL AND NOT modifie_main)::int AS fourn`);
  res.render('fournisseurs', { groupes, enAttente: att[0], iaActive: !!process.env.ANTHROPIC_API_KEY });
});

app.post('/fournisseurs/analyser', requireAuth, async (req, res) => {
  fournisseurs.mettreAJour();
  flash(req, 'Analyse des fournisseurs lancée — la page se mettra à jour d\'ici quelques instants.');
  res.redirect('/fournisseurs');
});

app.post('/fournisseurs/:id', requireAuth, async (req, res) => {
  const b = req.body;
  let id = Number(req.params.id);
  const url = b.url && /^https?:\/\//.test(b.url.trim()) ? b.url.trim() : null;
  // Renommage : si le nouveau nom correspond à un fournisseur existant, on fusionne.
  const nom = (b.nom || '').trim();
  if (nom) {
    const k = fournisseurs.cle(nom);
    const { rows: ex } = await pool.query('SELECT id FROM fournisseurs WHERE cle=$1 AND id<>$2', [k, id]);
    if (ex[0]) {
      await pool.query('UPDATE lignes SET fournisseur_id=$1 WHERE fournisseur_id=$2', [ex[0].id, id]);
      await pool.query('UPDATE operations SET fournisseur_id=$1 WHERE fournisseur_id=$2', [ex[0].id, id]);
      await pool.query('DELETE FROM fournisseurs WHERE id=$1', [id]);
      id = ex[0].id;
    } else if (k) {
      await pool.query('UPDATE fournisseurs SET nom=$1, cle=$2 WHERE id=$3', [nom.slice(0, 80), k, id]);
    }
  }
  await pool.query(
    `UPDATE fournisseurs SET type=$1, en_ligne=$2, url=$3, recuperation=$4, note=$5, automatise=$6, modifie_main=TRUE WHERE id=$7`,
    [b.type === 'recurrent' ? 'recurrent' : 'ponctuel', b.en_ligne === '1',
      url, ['email', 'api', 'portail', 'non'].includes(b.recuperation) ? b.recuperation : null,
      (b.note || '').trim() || null, b.automatise === '1', id]);
  flash(req, 'Fournisseur mis à jour.');
  res.redirect('/fournisseurs');
});

// Mode de récupération des factures, choisi par boutons dans la liste des fournisseurs.
const MODES = ['email', 'automatique', 'session', 'scan', 'rien'];
app.post('/fournisseurs/:id/mode', requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const mode = MODES.includes((req.body || {}).mode) ? req.body.mode : null;
  await pool.query(`UPDATE fournisseurs SET mode=$1, recup_annuelle = COALESCE($1 = 'session', FALSE), ecriture_auto = COALESCE($1 = 'rien', FALSE),
      automatise = CASE WHEN $1 IN ('email', 'automatique') THEN TRUE ELSE automatise END, modifie_main=TRUE WHERE id=$2`, [mode, id]);
  // Opérations créées d'office (session annuelle sans justificatif, écriture sans facture) qui ne correspondent plus au mode :
  // elles redeviennent des débits à rapprocher.
  const { rows } = await pool.query(`SELECT id FROM operations WHERE fournisseur_id=$1 AND justif_data IS NULL AND (
      (justif_attendu AND $2 IS DISTINCT FROM 'session')
      OR (notes LIKE 'Écriture automatique%' AND $2 IS DISTINCT FROM 'rien'))`, [id, mode]);
  const ids = rows.map((r) => r.id);
  if (ids.length) {
    await pool.query('UPDATE lignes SET operation_id=NULL WHERE operation_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM reglements WHERE operation_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM operations WHERE id = ANY($1)', [ids]);
  }
  if (['session', 'rien'].includes(mode)) await releves.rapprocher();
  if ((req.get('Accept') || '').includes('application/json')) return res.json({ ok: true, mode });
  res.redirect('/fournisseurs');
});

// ---------- rien à faire (URSSAF, impôts, salaires…) : simple consultation ----------
app.get('/rien-a-faire', requireAuth, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT f.id, f.nom, f.note, COUNT(o.id)::int AS nb, COALESCE(SUM(o.montant_ttc), 0) AS total, MAX(o.date_op) AS dernier,
      string_agg(DISTINCT e.nom, ', ') AS societes
    FROM fournisseurs f LEFT JOIN operations o ON o.fournisseur_id = f.id LEFT JOIN entites e ON e.id = o.entite_id
    WHERE f.mode = 'rien' GROUP BY f.id ORDER BY COALESCE(SUM(o.montant_ttc), 0) DESC, f.nom`);
  res.render('rien_a_faire', { liste: rows });
});

// ---------- à scanner : débits du relevé dont le ticket n'a pas encore été déposé ----------
app.get('/a-scanner', requireAuth, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT l.id, l.date_op, l.libelle, l.montant, f.nom AS fournisseur, e.nom AS entite, c.banque, c.nature, c.id AS compte_id
    FROM lignes l JOIN fournisseurs f ON f.id = l.fournisseur_id JOIN comptes c ON c.id = l.compte_id
      LEFT JOIN entites e ON e.id = c.entite_id
    WHERE f.mode = 'scan' AND l.operation_id IS NULL AND l.total_carte IS NULL AND NOT l.ignoree AND l.note_frais_id IS NULL AND NOT l.intergroup AND l.montant < 0
    ORDER BY l.date_op DESC, l.id`);
  res.render('a_scanner', { lignes: rows });
});

// ---------- session annuelle de téléchargement (sites avec identifiant) ----------
app.get('/session-annuelle', requireAuth, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT f.id, f.nom, f.url,
      COUNT(o.id) FILTER (WHERE o.justif_attendu)::int AS attendus,
      COALESCE(SUM(o.montant_ttc) FILTER (WHERE o.justif_attendu), 0) AS total,
      string_agg(DISTINCT to_char(o.date_op, 'YYYY'), ', ') FILTER (WHERE o.justif_attendu) AS exercices,
      MIN(o.date_op) FILTER (WHERE o.justif_attendu) AS plus_ancien
    FROM fournisseurs f LEFT JOIN operations o ON o.fournisseur_id = f.id
    WHERE f.recup_annuelle GROUP BY f.id ORDER BY COUNT(o.id) FILTER (WHERE o.justif_attendu) DESC, f.nom`);
  res.render('session_annuelle', { liste: rows, f: null, ops: [] });
});

app.get('/session-annuelle/:id', requireAuth, async (req, res) => {
  const { rows: f } = await pool.query('SELECT id, nom, url FROM fournisseurs WHERE id=$1', [req.params.id]);
  if (!f[0]) return res.redirect('/session-annuelle');
  const { rows: ops } = await pool.query(`
    SELECT o.id, o.date_op, o.montant_ttc, o.libelle, e.nom AS entite, o.justif_attendu
    FROM operations o LEFT JOIN entites e ON e.id = o.entite_id
    WHERE o.fournisseur_id = $1 AND (o.justif_attendu OR o.notes = 'Justificatif récupéré lors de la session annuelle')
    ORDER BY o.justif_attendu DESC, o.date_op`, [f[0].id]);
  const { rows: enCours } = await pool.query("SELECT COUNT(*)::int AS n FROM lots WHERE auto AND info = 'Session annuelle de téléchargement' AND statut = 'en_cours'");
  res.render('session_annuelle', { liste: null, f: f[0], ops, enCours: enCours[0].n });
});

// ---------- boîte factures (e-mails) ----------
app.get('/boite', requireAuth, async (req, res) => {
  const { rows: mails } = await pool.query(`
    SELECT m.*,
      (SELECT json_agg(json_build_object('id', o.id, 'tiers', o.tiers, 'libelle', o.libelle, 'montant', o.montant_ttc))
         FROM depots d JOIN operations o ON o.id = d.operation_id
         WHERE d.lot_id = ANY(m.lot_ids)) AS ops,
      (SELECT MIN(d.id) FROM depots d WHERE d.lot_id = ANY(m.lot_ids) AND d.statut = 'a_valider') AS a_valider
    FROM emails_recus m ORDER BY m.recu_le DESC NULLS LAST, m.id DESC LIMIT 200`);
  // Fournisseurs en mode « Email → factures@ » : ceux dont une facture est déjà arrivée par la boîte, et ceux à basculer.
  const { rows: fourn } = await pool.query(`
    SELECT f.id, f.nom,
      (SELECT MAX(l.created_at) FROM operations o JOIN depots d ON d.operation_id = o.id JOIN lots l ON l.id = d.lot_id
        WHERE o.fournisseur_id = f.id AND l.source = 'email') AS derniere
    FROM fournisseurs f WHERE f.mode = 'email' ORDER BY f.nom`);
  res.render('boite', { mails, etat: boite.etat(), active: boite.active(),
    recus: fourn.filter((f) => f.derniere), aBasculer: fourn.filter((f) => !f.derniere) });
});

app.post('/boite/relever', requireAuth, async (req, res) => {
  const r = await boite.relever({ mettreEnFile });
  flash(req, r.erreur ? `Connexion à la boîte impossible : ${r.erreur}` : `${r.nouveaux} nouvel(s) e-mail(s) relevé(s).`, r.erreur ? 'err' : 'ok');
  res.redirect('/boite');
});

// ---------- export CSV (pour l'expert-comptable) ----------
app.get('/export.csv', requireAuth, async (req, res) => {
  const { sql, params } = buildFilters(req.query);
  const { rows } = await pool.query(`${OPS_SELECT} ${sql} ORDER BY e.nom NULLS LAST, o.date_op, o.id`, params);
  const esc = (s) => {
    const t = s === null || s === undefined ? '' : String(s);
    return /[;"\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const num = (n) => Number(n).toFixed(2).replace('.', ',');
  const lines = [['Société', 'Date', 'Type', 'Catégorie', 'Libellé', 'Tiers', 'N° facture', 'Montant TTC', 'TVA', 'Montant HT', 'Paiement', 'Carte', 'Livraison', 'Règlement', 'Justificatif', 'Notes'].join(';')];
  for (const r of rows) {
    const d = r.date_op;
    const date = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
    lines.push([r.entite || 'À déterminer', date, r.type === 'recette' ? 'Recette' : 'Dépense', r.categorie, r.libelle, r.tiers, r.numero_facture,
      num(r.montant_ttc), num(r.tva), num(r.montant_ttc - r.tva), r.paiement, r.carte, r.livraison, r.reglement, r.justif_nom ? 'oui' : 'non', r.notes].map(esc).join(';'));
  }
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="export-compta.csv"');
  res.send('﻿' + lines.join('\r\n'));
});

// ---------- synthèse ----------
app.get('/synthese', requireAuth, async (req, res) => {
  const annee = Number(req.query.annee) || new Date().getFullYear();
  const { rows } = await pool.query(`
    SELECT e.nom AS entite, EXTRACT(MONTH FROM o.date_op)::int AS mois,
      SUM(CASE WHEN o.type='recette' THEN o.montant_ttc ELSE 0 END) AS recettes,
      SUM(CASE WHEN o.type='depense' THEN o.montant_ttc ELSE 0 END) AS depenses
    FROM entites e LEFT JOIN operations o ON o.entite_id = e.id AND EXTRACT(YEAR FROM o.date_op) = $1 AND NOT o.perso
    GROUP BY e.nom, mois ORDER BY e.nom, mois`, [annee]);
  const parEntite = {};
  for (const r of rows) {
    parEntite[r.entite] = parEntite[r.entite] || { mois: {}, recettes: 0, depenses: 0 };
    if (r.mois) {
      parEntite[r.entite].mois[r.mois] = { recettes: Number(r.recettes), depenses: Number(r.depenses) };
      parEntite[r.entite].recettes += Number(r.recettes);
      parEntite[r.entite].depenses += Number(r.depenses);
    }
  }
  const { rows: annees } = await pool.query(
    'SELECT DISTINCT EXTRACT(YEAR FROM date_op)::int AS a FROM operations ORDER BY a DESC');
  res.render('synthese', { annee, parEntite, annees: annees.map((x) => x.a) });
});

// ---------- compte de résultat simplifié (HT, par société et par catégorie) ----------
// Réglages d'une société : exercice comptable et modèle de facture de vente.
app.post('/admin/entites/:id', requireAdmin, upload.single('logo'), async (req, res) => {
  const b = req.body, t = (x) => (x || '').trim() || null;
  await pool.query(`UPDATE entites SET debut_exercice=$1, facture_prefixe=$2, facture_prochain=$3, facture_tva_intra=$4, facture_mention_tva=$5,
      facture_banque=$6, facture_conditions=$7, facture_penalites=$8, facture_pied=$9, facture_adresse=$11 WHERE id=$10`,
    [Math.min(12, Math.max(1, Number(b.debut_exercice) || 1)), b.facture_prefixe ?? '', Math.max(1, Number(b.facture_prochain) || 1),
      t(b.facture_tva_intra), t(b.facture_mention_tva), t(b.facture_banque), t(b.facture_conditions), t(b.facture_penalites), t(b.facture_pied),
      req.params.id, t(b.facture_adresse)]);
  if (req.file && /^image\//.test(req.file.mimetype)) {
    await pool.query('UPDATE entites SET logo=$1, logo_type=$2 WHERE id=$3', [req.file.buffer, req.file.mimetype, req.params.id]);
  }
  flash(req, 'Réglages de la société enregistrés.');
  res.redirect('/admin#societes');
});

// Opérations sans société mais avec un justificatif : on relit le document pour y trouver la société destinataire.
async function societesDepuisJustificatifs() {
  if (!process.env.ANTHROPIC_API_KEY) return;
  const { rows } = await pool.query(`SELECT id, justif_data, justif_type, montant_ttc FROM operations
    WHERE entite_id IS NULL AND justif_data IS NOT NULL AND type = 'depense' ORDER BY id DESC LIMIT 200`);
  const { entites, categories } = await refs();
  let n = 0;
  for (const o of rows) {
    try {
      const docs = await analyser(o.justif_data, o.justif_type, categories.map((c) => c.nom));
      const d = docs.find((x) => x.societe_nom && (!x.montant_ttc || Math.abs(x.montant_ttc - Number(o.montant_ttc)) < 0.01)) || docs.find((x) => x.societe_nom);
      const ent = d && entites.find((e) => e.nom === d.societe_nom);
      if (ent) { await pool.query('UPDATE operations SET entite_id=$1 WHERE id=$2 AND entite_id IS NULL', [ent.id, o.id]); n++; }
    } catch (e) { console.error('Société depuis justificatif :', e.message); }
  }
  if (n) console.log(`Société retrouvée sur ${n} justificatif(s).`);
}
setTimeout(async () => {
  try {
    const { rows: ctl } = await pool.query("SELECT 1 FROM app_config WHERE cle='controle_soldes_1'");
    if (!ctl[0]) {
      await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('controle_soldes_1', '1') ON CONFLICT DO NOTHING");
      const { rows: rs } = await pool.query('SELECT id FROM releves WHERE solde_debut IS NOT NULL AND solde_fin IS NOT NULL ORDER BY id');
      for (const x of rs) await controlerSoldes(x.id);
      // Ligne signalée (relevé CIC …0901 de janvier 2026) : imprimée au débit, lue en crédit.
      await pool.query(`UPDATE lignes SET montant = -montant, signe_corrige = TRUE, operation_id = NULL
        WHERE libelle LIKE 'VIR FACTURE 252 - MOINS REGUL%' AND montant = 18835.39`);
      await releves.rapprocher();
    }
    // Loyer T1 2026 (opération 1400) payé le 30/01/2026 moins la régularisation de charges 2025 (avoir 1402).
    const { rows: loy } = await pool.query("SELECT 1 FROM app_config WHERE cle='loyer_t1_2026_1'");
    if (!loy[0]) {
      await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('loyer_t1_2026_1', '1') ON CONFLICT DO NOTHING");
      const { rows: lg } = await pool.query("SELECT id FROM lignes WHERE libelle LIKE 'VIR FACTURE 252 - MOINS REGUL%' AND montant = -18835.39 AND operation_id IS NULL");
      const { rows: ok } = await pool.query("SELECT COUNT(*)::int n FROM operations WHERE (id=1400 AND tiers ILIKE '%PIERREVAL%') OR (id=1402 AND montant_ttc = -1262.45)");
      if (lg[0] && ok[0].n === 2) {
        await pool.query(`UPDATE operations SET montant_debite=18835.39, reglement='Réglé', reglement_saisi=TRUE, date_paiement='2026-01-30',
          notes=CONCAT_WS(E'\n', notes, 'Payé 18 835,39 € le 30/01/2026 (« VIR FACTURE 252 - MOINS REGUL ») : loyer moins la régularisation de charges 2025 (opération n° 1402, 1 262,45 €). Le virement correspond à 20 097,84 € − 1 262,45 € : reste 58,79 € à vérifier avec Pierreval.') WHERE id=1400`);
        await pool.query(`UPDATE operations SET reglement='Réglé', reglement_saisi=TRUE, date_paiement='2026-01-30',
          notes=CONCAT_WS(E'\n', notes, 'Avoir déduit du virement de loyer du 30/01/2026 (opération n° 1400).') WHERE id=1402`);
        await pool.query('UPDATE lignes SET operation_id=1400 WHERE id=$1', [lg[0].id]);
        console.log('Loyer T1 2026 rapproché (ligne ' + lg[0].id + ')');
      }
    }
    // Rent A Car 1283 (373,76 €) : payée en 3 lignes (176,20 € puis caution 1 970,56 € débitée / 1 773,00 € restituée).
    // Les écritures automatiques de ces lignes faisaient doublon : supprimées ; plus d'écriture automatique pour Rent A Car.
    if (!(await pool.query("SELECT 1 FROM app_config WHERE cle='rentacar_1283'")).rows[0]) {
      const { rows: ok } = await pool.query("SELECT 1 FROM operations WHERE id=1283 AND montant_ttc=373.76 AND tiers ILIKE '%rent a car%'");
      if (ok[0]) {
        const { rows: fr } = await pool.query('SELECT DISTINCT fournisseur_id FROM lignes WHERE id IN (2743,2758,2759) AND fournisseur_id IS NOT NULL');
        await pool.query(`UPDATE lignes SET operation_id=NULL WHERE id IN (2743,2758,2759) AND libelle ILIKE '%RENT A CAR%'`);
        await pool.query(`DELETE FROM operations WHERE id IN (152,153,154) AND justif_data IS NULL AND tiers ILIKE '%rent a car%'
          AND NOT EXISTS (SELECT 1 FROM lignes x WHERE x.operation_id = operations.id)`);
        await pool.query("UPDATE lignes SET operation_id=1283 WHERE id=2743 AND NOT EXISTS (SELECT 1 FROM lignes WHERE operation_id=1283)");
        await pool.query("UPDATE lignes SET ignoree=TRUE WHERE id IN (2758,2759)");
        await pool.query("UPDATE operations SET paiement='CB CIC', reglement='Réglé', reglement_saisi=TRUE, date_paiement='2026-01-23', updated_at=NOW() WHERE id=1283");
        for (const f of fr) await pool.query("UPDATE fournisseurs SET mode='scan', recup_annuelle=FALSE, ecriture_auto=FALSE WHERE id=$1", [f.fournisseur_id]);
      }
      await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('rentacar_1283', '1') ON CONFLICT DO NOTHING");
    }
    // Investissements : mise en service = date de la facture quand elle n'est pas renseignée.
    await pool.query('UPDATE operations SET amort_debut = date_op WHERE investissement AND amort_debut IS NULL');
    // 1420 (PW Transports, 25 € virés le 02/12) et 1396 (Pierreval T3, 0,10 € virés le 02/12) : rapprochées, complément attendu.
    if (!(await pool.query("SELECT 1 FROM app_config WHERE cle='complements_1'")).rows[0]) {
      await pool.query(`UPDATE lignes SET operation_id=1396 WHERE operation_id IS NULL AND date_op='2026-08-26' AND montant=-20156.53
        AND libelle ILIKE '%PIERREVAL%' AND NOT EXISTS (SELECT 1 FROM lignes WHERE operation_id=1396)`);
      await pool.query(`UPDATE operations SET attente_complement = CASE id
          WHEN 1420 THEN 'Virement de 25 € (TVA restante) fait le 02/12/2026 — à rattacher quand le relevé de décembre sera chargé'
          WHEN 1396 THEN 'Virement de 0,10 € fait le 02/12/2026 — à rattacher quand le relevé de décembre sera chargé' END,
        reglement='Partiellement réglé', reglement_saisi=TRUE WHERE id IN (1420, 1396)`);
      await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('complements_1', '1') ON CONFLICT DO NOTHING");
    }
    // Lignes dont le justificatif a été demandé à Léon par email le 06/12/2026.
    await pool.query("UPDATE lignes SET tag='Email à Léon' WHERE id IN (2503, 2491, 2490, 2473, 2481, 2488) AND tag IS NULL AND operation_id IS NULL");
    // Revenus : virements reçus enregistrés automatiquement en recettes (réglage provisoire, voulu le 06/12/2026).
    await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('revenus_auto', '1') ON CONFLICT DO NOTHING");
    // 1310 : ticket effacé, retrouvé sur la carte CIC SaN (La Toque d'Or, Romainville, 10/06/2026, 12,90 €) ; infos écrites sur le ticket.
    if (!(await pool.query("SELECT 1 FROM app_config WHERE cle='ticket_1310'")).rows[0]) {
      const { rows: l } = await pool.query(`SELECT l.id FROM lignes l JOIN comptes c ON c.id=l.compte_id WHERE l.date_op='2026-06-10'
        AND l.montant=-12.90 AND l.libelle ILIKE '%TOQUE D%OR%' AND l.operation_id IS NULL AND c.numero='9570'`);
      if (l[0] && (await pool.query("SELECT 1 FROM operations WHERE id=1310 AND montant_ttc=12.90")).rows[0]) {
        await pool.query(`UPDATE operations SET date_op='2026-06-10', tiers='La Toque d''Or (Romainville)', libelle='Repas au restaurant',
          tva=1.17, paiement='CB CIC', reglement='Réglé', reglement_saisi=TRUE, date_paiement='2026-06-10',
          note_tampon='Ticket effacé, complété d''après le relevé de la carte CIC …9570 : La Toque d''Or, Romainville, le 10/06/2026. Total TTC 12,90 € dont TVA 10 % 1,17 € (HT 11,73 €), payé par CB CIC.',
          updated_at=NOW() WHERE id=1310`);
        await pool.query('UPDATE lignes SET operation_id=1310 WHERE id=$1', [l[0].id]);
        await tamponner(1310, libPaiement);
      }
      await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('ticket_1310', '1') ON CONFLICT DO NOTHING");
    }
    // 1388 : bordereaux de 4 remises de chèques LMF du 23/02/2026 (Cash Services Meudon) → 4 recettes rapprochées des remises.
    if (!(await pool.query("SELECT 1 FROM app_config WHERE cle='remises_1388'")).rows[0]) {
      const { rows: ok } = await pool.query("SELECT 1 FROM operations WHERE id=1388 AND tiers ILIKE 'Cash Services%'");
      if (ok[0]) {
        const lmf = (await pool.query("SELECT id FROM entites WHERE nom='LMF'")).rows[0].id;
        const cat = ((await pool.query("SELECT id FROM categories WHERE nom='Ventes / honoraires'")).rows[0] || {}).id || null;
        const lib = (n) => `Remise de chèques du 23/02/2026 (${n} chèque${n > 1 ? 's' : ''}) — Cash Services Meudon`;
        await pool.query(`UPDATE operations SET type='recette', entite_id=$1, categorie_id=$2, libelle=$3, tiers='Remise de chèques',
          montant_ttc=183.79, tva=0, paiement='Virement / prélèvement CIC', reglement='Réglé', reglement_saisi=TRUE, date_paiement='2026-02-23',
          notes='Bordereaux des 4 remises du 23/02/2026 (10 chèques au total) : 540,00 + 506,83 + 183,79 + 135,79', updated_at=NOW() WHERE id=1388`,
        [lmf, cat, lib(2)]);
        await pool.query("UPDATE lignes SET operation_id=1388 WHERE id=2320 AND operation_id IS NULL");
        for (const [ligne, montant, n] of [[2319, 506.83, 5], [2318, 540.00, 1], [2317, 135.79, 2]]) {
          const { rows } = await pool.query(`INSERT INTO operations (entite_id, date_op, type, categorie_id, libelle, tiers, montant_ttc, tva, paiement,
              reglement, reglement_saisi, date_paiement, notes, justif_nom, justif_type, justif_data, justif_orig, justif_orig_type, type_document)
            SELECT entite_id, date_op, type, categorie_id, $1, tiers, $2, 0, paiement, reglement, TRUE, date_paiement, notes,
              justif_nom, justif_type, justif_data, justif_orig, justif_orig_type, type_document FROM operations WHERE id=1388 RETURNING id`,
          [lib(n), montant]);
          await pool.query('UPDATE lignes SET operation_id=$1 WHERE id=$2 AND operation_id IS NULL', [rows[0].id, ligne]);
        }
      }
      await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('remises_1388', '1') ON CONFLICT DO NOTHING");
    }
    // Photos converties en PDF (traduction) : page refaite aux proportions de la photo (une fois).
    if (!(await pool.query("SELECT 1 FROM app_config WHERE cle='photos_pdf_1'")).rows[0]) {
      await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('photos_pdf_1', '1') ON CONFLICT DO NOTHING");
      const { rows } = await pool.query("SELECT id FROM operations WHERE justif_orig_type LIKE 'image/%' AND COALESCE(traduction, '') <> ''");
      setImmediate(async () => { for (const r of rows) await tamponner(r.id, libPaiement).catch(() => {}); });
    }
    // Dépôt 371 (ticket israélien à l'envers) : société, paiement et montant lus à la main (« MEMMI CC », 430 ₪).
    if (!(await pool.query("SELECT 1 FROM app_config WHERE cle='depot_371'")).rows[0]) {
      await pool.query(`UPDATE depots SET resultat = resultat || '{"societe":"MEMMI","societe_nom":"Memmi","paiement":"Avance CC","mentions_manuscrites":"MEMMI CC","devise":"ILS","montant_devise":430}'::jsonb
        WHERE id=371 AND statut='a_valider'`);
      await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('depot_371', '1') ON CONFLICT DO NOTHING");
    }
    // Amroodlabs 1543 / 1560 : on garde les deux factures séparées (1411, 1414) et on supprime la saisie groupée 1379.
    if (!(await pool.query("SELECT 1 FROM app_config WHERE cle='amroodlabs_2'")).rows[0]
      && (await pool.query("SELECT 1 FROM app_config WHERE cle='amroodlabs_1'")).rows[0]) {
      const { rows: g } = await pool.query("SELECT 1 FROM operations WHERE id=1379 AND tiers ILIKE '%amrood%' AND montant_ttc=14416");
      if (g[0]) {
        await pool.query('UPDATE lignes SET operation_id=NULL WHERE operation_id=1379');
        await pool.query('DELETE FROM operations WHERE id=1379');
      }
      const { rowCount } = await pool.query("UPDATE lignes SET operation_id=1411 WHERE id=2092 AND operation_id IS NULL AND libelle ILIKE '%AMROOD%'");
      if (rowCount) {
        await pool.query(`UPDATE operations SET montant_debite=7337.04, reglement='Réglé', reglement_saisi=TRUE, date_paiement='2026-04-28', updated_at=NOW()
          WHERE id=1411 AND tiers ILIKE '%amrood%'`);
        await pool.query(`UPDATE operations SET compense_avec=1411, montant_debite=5033.81, reglement='Réglé', reglement_saisi=TRUE,
          date_paiement='2026-04-28', updated_at=NOW() WHERE id=1414 AND tiers ILIKE '%amrood%'`);
      }
      await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('amroodlabs_2', '1') ON CONFLICT DO NOTHING");
    }
    // Factures Amroodlabs (USD) : rapprochées des virements CIC SaN, montant débité en € (au cours du virement,
    // réparti au prorata quand un virement règle deux factures). Une seule fois.
    if (!(await pool.query("SELECT 1 FROM app_config WHERE cle='amroodlabs_1'")).rows[0]) {
      const liens = [[1421, 3309, 5120.24], [1395, 3284, 8165.67], [1390, 3083, 7500.51], [1379, 2092, 12370.85],
        [1401, 2909, 6934.63], [1350, 3242, 6700.21], [1351, 2970, 6798.12]];
      for (const [op, ligne, eur] of liens) {
        const { rowCount } = await pool.query(`UPDATE lignes SET operation_id=$1 WHERE id=$2 AND operation_id IS NULL
          AND libelle ILIKE '%AMROOD%' AND NOT EXISTS (SELECT 1 FROM lignes WHERE operation_id=$1)`, [op, ligne]);
        if (rowCount) await pool.query(`UPDATE operations o SET montant_debite=$2, reglement='Réglé', reglement_saisi=TRUE,
          date_paiement=l.date_op, updated_at=NOW() FROM lignes l WHERE o.id=$1 AND l.operation_id=o.id`, [op, eur]);
      }
      // Seconde facture d'un même virement : réglée avec la première.
      for (const [op, avec, eur] of [[1394, 1395, 4813.69], [1391, 1390, 5800.80]]) {
        await pool.query(`UPDATE operations o SET compense_avec=$2, montant_debite=$3, reglement='Réglé', reglement_saisi=TRUE,
          date_paiement=(SELECT date_paiement FROM operations WHERE id=$2), updated_at=NOW() WHERE o.id=$1 AND o.compense_avec IS NULL
          AND o.tiers ILIKE '%amrood%'`, [op, avec, eur]);
      }
      // Facture 1429 payée en deux virements (7 086,72 + 720 USD) : le second virement est le complément.
      await pool.query("UPDATE lignes SET ignoree=TRUE WHERE id=3241 AND operation_id IS NULL AND libelle ILIKE '%AMROOD%'");
      await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('amroodlabs_1', '1') ON CONFLICT DO NOTHING");
    }
    await pool.query("UPDATE operations SET compense_avec=1400 WHERE id=1402 AND compense_avec IS NULL AND montant_ttc = -1262.45 AND EXISTS (SELECT 1 FROM operations WHERE id=1400)");
    const { rows: rep } = await pool.query("SELECT 1 FROM app_config WHERE cle='facturettes_doublons_1'");
    if (!rep[0]) {
      await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('facturettes_doublons_1', '1') ON CONFLICT DO NOTHING");
      // Reçus rattachés qui sont en fait le même ticket (même n°) : on les retire ; l'opération est bien un ticket de caisse.
      const { rows: dbl } = await pool.query(`SELECT o.id, d.id AS depot_id FROM operations o
        JOIN depots d ON d.operation_id = o.id AND d.resultat->>'type_document' = 'facturette'
        WHERE o.recu_nom IS NOT NULL AND regexp_replace(lower(COALESCE(o.numero_facture, '')), '[^a-z0-9]', '', 'g') <> ''
          AND regexp_replace(lower(o.numero_facture), '[^a-z0-9]', '', 'g') = regexp_replace(lower(COALESCE(d.resultat->>'numero_facture', '')), '[^a-z0-9]', '', 'g')`);
      for (const x of dbl) {
        await pool.query(`UPDATE operations SET recu_nom=NULL, recu_type=NULL, recu_data=NULL, type_document='ticket',
          livraison=COALESCE(livraison, 'Livré') WHERE id=$1`, [x.id]);
        await pool.query("UPDATE depots SET statut='ignore', operation_id=NULL WHERE id=$1", [x.depot_id]);
      }
      console.log(`Facturettes : ${dbl.length} doublons de ticket retirés`);
      // Opération 655 (Auchan Vélizy, ticket 14889) signalée : le reçu joint est le même ticket.
      await pool.query(`UPDATE operations SET recu_nom=NULL, recu_type=NULL, recu_data=NULL, type_document='ticket',
        livraison=COALESCE(livraison, 'Livré') WHERE id=655 AND numero_facture='14889'`);
    }
    const { rows } = await pool.query("SELECT 1 FROM app_config WHERE cle='facturettes_1'");
    if (!rows[0]) {
      await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('facturettes_1', '1') ON CONFLICT DO NOTHING");
      await nettoyerFacturettes();
    }
    await traiterFacturettes();
  } catch (e) { console.error('Facturettes :', e.message); }
}, 20000);

setTimeout(async () => {
  try {
    const { rows } = await pool.query("SELECT 1 FROM app_config WHERE cle='societes_justifs_2'");
    if (rows[0]) return;
    await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('societes_justifs_2', '1') ON CONFLICT DO NOTHING");
    await societesDepuisJustificatifs();
  } catch (e) { console.error(e.message); }
}, 30000);

// ---------- factures de vente (numérotation propre à chaque société) ----------
const num = (x) => { const n = parseFloat(String(x ?? '').replace(/\s/g, '').replace(',', '.')); return Number.isFinite(n) ? n : 0; };
function totauxFacture(f) {
  const r2 = (x) => Math.round(x * 100) / 100;
  const ht = r2((f.lignes || []).reduce((s, l) => s + num(l.montant), 0));
  const tva = r2(ht * num(f.taux_tva) / 100);
  const frais = r2((f.frais || []).reduce((s, l) => s + num(l.montant), 0));
  const ttc = r2(ht + tva + frais);
  return { ht, tva, ttcPrestation: r2(ht + tva), frais, ttc, acompte: num(f.acompte), aPayer: r2(ttc - num(f.acompte)) };
}
function factureDepuisForm(b) {
  const tab = (x) => (Array.isArray(x) ? x : x == null ? [] : [x]);
  const paires = (d, m) => tab(d).map((x, i) => ({ designation: String(x || '').trim(), montant: num(tab(m)[i]) }))
    .filter((l) => l.designation || l.montant);
  return { entite_id: Number(b.entite_id), date: b.date || null, client_nom: (b.client_nom || '').trim(), client_adresse: (b.client_adresse || '').trim(),
    client_tva: (b.client_tva || '').trim() || null, bon_commande: (b.bon_commande || '').trim() || null,
    lignes: paires(b.l_designation, b.l_montant), frais: paires(b.f_designation, b.f_montant),
    taux_tva: num(b.taux_tva), acompte: num(b.acompte), conditions: (b.conditions || '').trim() || null,
    titre: (b.titre || '').trim() || null, client_entite_id: Number(b.client_entite_id) || null, validite_jours: Number(b.validite_jours) || 30, prospect_id: Number(b.prospect_id) || null,
    sans_ecriture: b.sans_ecriture === '1' };
}

app.get('/factures-vente', requireAuth, async (req, res) => {
  const { rows: entites } = await pool.query('SELECT id, nom, facture_prefixe, facture_prochain FROM entites ORDER BY nom');
  const societe = Number(req.query.societe) || null;
  const { rows: factures } = await pool.query(`
    SELECT f.*, e.nom AS entite, o.reglement, dv.numero AS devis_numero FROM factures_vente f JOIN entites e ON e.id = f.entite_id
      LEFT JOIN operations o ON o.id = f.operation_id LEFT JOIN devis dv ON dv.id = f.devis_id
    WHERE ($1::int IS NULL OR f.entite_id = $1)
    ORDER BY f.statut = 'brouillon' DESC, f.date DESC NULLS FIRST, f.id DESC`, [societe]);
  factures.forEach((f) => { f.totaux = totauxFacture(f); });
  res.render('factures_vente', { entites, factures, societe });
});

async function clientsConnus() {
  const { rows } = await pool.query(`SELECT DISTINCT ON (lower(client_nom)) client_nom, client_adresse, client_tva
    FROM factures_vente WHERE client_nom <> '' ORDER BY lower(client_nom), id DESC`);
  return rows;
}

app.get('/factures-vente/nouvelle', requireAuth, async (req, res) => {
  const { rows: e } = await pool.query('SELECT * FROM entites WHERE id=$1', [req.query.entite]);
  if (!e[0]) return res.redirect('/factures-vente');
  const f = { entite_id: e[0].id, date: new Date().toISOString().slice(0, 10), lignes: [{}], frais: [], taux_tva: 20, acompte: 0,
    conditions: e[0].facture_conditions || '' };
  res.render('facture_vente_form', { f, entite: e[0], clients: await clientsConnus(), groupe: await groupe() });
});

app.post('/factures-vente', requireAuth, async (req, res) => {
  const f = factureDepuisForm(req.body);
  const { rows } = await pool.query(`INSERT INTO factures_vente (entite_id, date, client_nom, client_adresse, client_tva, bon_commande,
      lignes, frais, taux_tva, acompte, conditions, client_entite_id, titre, sans_ecriture) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
    [f.entite_id, f.date, f.client_nom, f.client_adresse, f.client_tva, f.bon_commande, JSON.stringify(f.lignes), JSON.stringify(f.frais),
      f.taux_tva, f.acompte, f.conditions, f.client_entite_id, f.titre, f.sans_ecriture]);
  flash(req, 'Brouillon enregistré. Vérifiez-le puis cliquez sur « Émettre » pour lui attribuer son numéro.');
  res.redirect(`/factures-vente/${rows[0].id}`);
});

async function factureVente(id) {
  const { rows } = await pool.query(`SELECT f.*, e.nom AS entite, e.facture_tva_intra, e.facture_adresse, e.facture_mention_tva, e.facture_banque,
      e.facture_penalites, e.facture_pied, e.facture_prefixe, e.facture_prochain, (e.logo IS NOT NULL) AS a_logo, o.reglement, dv.numero AS devis_numero
    FROM factures_vente f JOIN entites e ON e.id = f.entite_id LEFT JOIN operations o ON o.id = f.operation_id
      LEFT JOIN devis dv ON dv.id = f.devis_id WHERE f.id=$1`, [id]);
  if (rows[0]) rows[0].totaux = totauxFacture(rows[0]);
  return rows[0];
}

app.get('/factures-vente/:id', requireAuth, async (req, res) => {
  const f = await factureVente(req.params.id);
  if (!f) return res.redirect('/factures-vente');
  const { rows: pe } = await pool.query("SELECT * FROM pennylane_envois WHERE type='vente' AND objet_id=$1", [f.id]);
  res.render('facture_vente', { f, impression: req.query.imprimer === '1', pl: { actif: !!pennylane.token(f.entite_id), envoi: pe[0] } });
});

app.get('/factures-vente/:id/modifier', requireAuth, async (req, res) => {
  const f = await factureVente(req.params.id);
  if (!f || f.statut !== 'brouillon') return res.redirect(`/factures-vente/${req.params.id}`);
  const { rows: e } = await pool.query('SELECT * FROM entites WHERE id=$1', [f.entite_id]);
  res.render('facture_vente_form', { f, entite: e[0], clients: await clientsConnus(), groupe: await groupe() });
});

app.post('/factures-vente/:id', requireAuth, async (req, res) => {
  const f = factureDepuisForm(req.body);
  await pool.query(`UPDATE factures_vente SET date=$1, client_nom=$2, client_adresse=$3, client_tva=$4, bon_commande=$5, lignes=$6, frais=$7,
      taux_tva=$8, acompte=$9, conditions=$10, client_entite_id=$12, titre=$13, sans_ecriture=$14 WHERE id=$11 AND statut='brouillon'`,
    [f.date, f.client_nom, f.client_adresse, f.client_tva, f.bon_commande, JSON.stringify(f.lignes), JSON.stringify(f.frais),
      f.taux_tva, f.acompte, f.conditions, req.params.id, f.client_entite_id, f.titre, f.sans_ecriture]);
  res.redirect(`/factures-vente/${req.params.id}`);
});

app.post('/factures-vente/:id/supprimer', requireAuth, async (req, res) => {
  await pool.query("DELETE FROM factures_vente WHERE id=$1 AND statut='brouillon'", [req.params.id]);
  flash(req, 'Brouillon supprimé.');
  res.redirect('/factures-vente');
});

// Émission : numéro suivant de la société (attribué une seule fois, sans trou), puis recette « Ventes / honoraires » non réglée,
// qui sera rapprochée de l'encaissement sur le relevé.
app.post('/factures-vente/:id/emettre', requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: fr } = await client.query("SELECT * FROM factures_vente WHERE id=$1 AND statut='brouillon' FOR UPDATE", [req.params.id]);
    const f = fr[0];
    if (!f) { await client.query('ROLLBACK'); return res.redirect(`/factures-vente/${req.params.id}`); }
    const t = totauxFacture(f);
    if (!f.client_nom || !t.ht) {
      await client.query('ROLLBACK');
      flash(req, 'Client et au moins une ligne de prestation sont nécessaires pour émettre la facture.', 'err');
      return res.redirect(`/factures-vente/${f.id}/modifier`);
    }
    const { rows: e } = await client.query(
      'UPDATE entites SET facture_prochain = facture_prochain + 1 WHERE id=$1 RETURNING facture_prefixe, facture_prochain - 1 AS n', [f.entite_id]);
    const numero = `${e[0].facture_prefixe || ''}${e[0].n}`;
    const date = f.date || new Date().toISOString().slice(0, 10);
    // Facture déjà comptabilisée (factures à établir / non parvenues) : numéro attribué, aucune écriture de recette ni de charge.
    if (f.sans_ecriture) {
      await client.query("UPDATE factures_vente SET numero=$1, date=$2, statut='emise', emise_le=NOW() WHERE id=$3", [numero, date, f.id]);
      if (f.devis_id) await client.query("UPDATE devis SET statut='facture', facture_id=$1 WHERE id=$2", [f.id, f.devis_id]);
      await client.query('COMMIT');
      flash(req, `Facture ${numero} émise (déjà comptabilisée : aucune recette ni charge créée).`);
      return res.redirect(`/factures-vente/${f.id}`);
    }
    const { rows: cat } = await client.query("SELECT id FROM categories WHERE nom='Ventes / honoraires'");
    const { rows: op } = await client.query(`INSERT INTO operations (entite_id, date_op, type, categorie_id, libelle, tiers, montant_ttc, tva,
        notes, numero_facture, reglement, facture_vente_id, created_by)
      VALUES ($1,$2,'recette',$3,$4,$5,$6,$7,'Facture de vente émise depuis le logiciel',$8,'Non réglé',$9,$10) RETURNING id`,
      [f.entite_id, date, cat[0] ? cat[0].id : null, (f.lignes[0] && f.lignes[0].designation) || `Facture ${numero}`, f.client_nom,
        t.ttc, t.tva, numero, f.id, req.session.user.id]);
    await client.query("UPDATE factures_vente SET numero=$1, date=$2, statut='emise', emise_le=NOW(), operation_id=$3 WHERE id=$4",
      [numero, date, op[0].id, f.id]);
    // Client du groupe : la charge correspondante est créée chez lui (à payer, rapprochée de son virement).
    if (f.client_entite_id && f.client_entite_id !== f.entite_id) {
      const { rows: em } = await client.query('SELECT nom FROM entites WHERE id=$1', [f.entite_id]);
      const { rows: cs } = await client.query("SELECT id FROM categories WHERE nom='Sous-traitance'");
      const { rows: ch } = await client.query(`INSERT INTO operations (entite_id, date_op, type, categorie_id, libelle, tiers, montant_ttc, tva,
          notes, numero_facture, reglement, paiement, created_by)
        VALUES ($1,$2,'depense',$3,$4,$5,$6,$7,$8,$9,'Non réglé','Virement / prélèvement CIC',$10) RETURNING id`,
        [f.client_entite_id, date, cs[0] ? cs[0].id : null, (f.lignes[0] && f.lignes[0].designation) || `Facture ${numero}`, em[0].nom,
          t.ttc, t.tva, `Facture intergroupe ${numero} émise par ${em[0].nom} depuis le logiciel`, numero, req.session.user.id]);
      await client.query('UPDATE factures_vente SET charge_operation_id=$1 WHERE id=$2', [ch[0].id, f.id]);
    }
    if (f.devis_id) await client.query("UPDATE devis SET statut='facture', facture_id=$1 WHERE id=$2", [f.id, f.devis_id]);
    await client.query('COMMIT');
    flash(req, `Facture ${numero} émise et enregistrée en recette.`);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  await releves.rapprocher();
  res.redirect(`/factures-vente/${req.params.id}`);
});

// ---------- prospects et devis ----------
async function groupe() { return (await pool.query('SELECT id, nom FROM entites ORDER BY nom')).rows; }
const auteur = (req) => (req.session.user && (req.session.user.nom || req.session.user.email)) || null;

app.get('/prospects', requireAuth, async (req, res) => {
  const entites = await groupe();
  const societe = Number(req.query.societe) || null;
  const statut = req.query.statut || '';
  const { rows: prospects } = await pool.query(`SELECT p.*, e.nom AS entite,
      (SELECT texte FROM prospect_commentaires c WHERE c.prospect_id = p.id ORDER BY c.created_at DESC, c.id DESC LIMIT 1) AS dernier
    FROM prospects p JOIN entites e ON e.id = p.entite_id
    WHERE ($1::int IS NULL OR p.entite_id = $1) AND ($2 = '' OR p.statut = $2)
    ORDER BY p.statut IN ('gagne','perdu'), p.prochaine_action NULLS LAST, p.id DESC`, [societe, statut]);
  let sel = null;
  if (req.query.p) {
    const { rows } = await pool.query('SELECT p.*, e.nom AS entite FROM prospects p JOIN entites e ON e.id = p.entite_id WHERE p.id=$1', [req.query.p]);
    sel = rows[0] || null;
    if (sel) {
      sel.commentaires = (await pool.query('SELECT * FROM prospect_commentaires WHERE prospect_id=$1 ORDER BY created_at DESC, id DESC', [sel.id])).rows;
      sel.devis = (await pool.query('SELECT id, numero, statut FROM devis WHERE prospect_id=$1 ORDER BY id DESC', [sel.id])).rows;
    }
  }
  res.render('prospects', { entites, societe, statut, prospects, sel });
});

app.post('/prospects', requireAuth, async (req, res) => {
  const b = req.body || {};
  const ce = Number(b.client_entite_id) || null;
  const { rows } = await pool.query(`INSERT INTO prospects (entite_id, nom, contact, email, client_entite_id) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [Number(b.entite_id), (b.nom || '').trim(), (b.contact || '').trim() || null, (b.email || '').trim() || null, ce]);
  if ((b.texte || '').trim()) await pool.query('INSERT INTO prospect_commentaires (prospect_id, texte, auteur) VALUES ($1,$2,$3)', [rows[0].id, b.texte.trim(), auteur(req)]);
  res.redirect(`/prospects?p=${rows[0].id}`);
});

app.post('/prospects/:id', requireAuth, async (req, res) => {
  const b = req.body || {};
  await pool.query(`UPDATE prospects SET nom=$1, contact=$2, email=$3, telephone=$4, statut=$5, prochaine_action=$6, prochaine_action_txt=$7 WHERE id=$8`,
    [(b.nom || '').trim(), b.contact || null, b.email || null, b.telephone || null, b.statut || 'a_contacter', b.prochaine_action || null,
      b.prochaine_action_txt || null, req.params.id]);
  res.redirect(`/prospects?p=${req.params.id}`);
});

app.post('/prospects/:id/commentaire', requireAuth, async (req, res) => {
  const t = ((req.body || {}).texte || '').trim();
  if (t) await pool.query('INSERT INTO prospect_commentaires (prospect_id, texte, auteur) VALUES ($1,$2,$3)', [req.params.id, t, auteur(req)]);
  res.redirect(`/prospects?p=${req.params.id}`);
});

app.get('/devis', requireAuth, async (req, res) => {
  const entites = await groupe();
  const societe = Number(req.query.societe) || null;
  const { rows: devis } = await pool.query(`SELECT d.*, e.nom AS entite FROM devis d JOIN entites e ON e.id = d.entite_id
    WHERE ($1::int IS NULL OR d.entite_id = $1) ORDER BY d.statut = 'brouillon' DESC, d.date DESC NULLS FIRST, d.id DESC`, [societe]);
  devis.forEach((x) => { x.totaux = totauxFacture(x); });
  res.render('devis_liste', { entites, societe, devis });
});

const K_DEVIS = { base: '/devis', liste: 'Devis', nom: 'Devis', nouveau: 'Nouveau devis', devis: true };
async function devisNouveau(entiteId, depart) {
  const { rows: e } = await pool.query('SELECT * FROM entites WHERE id=$1', [entiteId]);
  if (!e[0]) return null;
  return { e: e[0], f: { entite_id: e[0].id, date: new Date().toISOString().slice(0, 10), lignes: [{}], frais: [], taux_tva: 20, acompte: 0,
    validite_jours: 30, conditions: e[0].facture_conditions || '', ...depart } };
}

app.get('/devis/nouveau', requireAuth, async (req, res) => {
  const n = await devisNouveau(req.query.entite, {});
  if (!n) return res.redirect('/devis');
  res.render('facture_vente_form', { f: n.f, entite: n.e, clients: await clientsConnus(), groupe: await groupe(), k: K_DEVIS });
});

app.post('/devis/depuis-prospect/:id', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM prospects WHERE id=$1', [req.params.id]);
  if (!rows[0]) return res.redirect('/prospects');
  const p = rows[0];
  const n = await devisNouveau(p.entite_id, { prospect_id: p.id, client_nom: p.nom, client_adresse: p.adresse || '', client_tva: p.tva || '',
    client_entite_id: p.client_entite_id });
  res.render('facture_vente_form', { f: n.f, entite: n.e, clients: await clientsConnus(), groupe: await groupe(), k: K_DEVIS });
});

app.post('/devis', requireAuth, async (req, res) => {
  const f = factureDepuisForm(req.body || {});
  const client = await pool.connect();
  let id;
  try {
    await client.query('BEGIN');
    const { rows: e } = await client.query(
      'UPDATE entites SET devis_prochain = devis_prochain + 1 WHERE id=$1 RETURNING devis_prefixe, devis_prochain - 1 AS n', [f.entite_id]);
    const numero = `${e[0].devis_prefixe || 'D-'}${String(e[0].n).padStart(3, '0')}`;
    const { rows } = await client.query(`INSERT INTO devis (entite_id, numero, prospect_id, date, validite_jours, client_nom, client_adresse, client_tva,
        client_entite_id, bon_commande, lignes, frais, taux_tva, acompte, conditions, titre)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [f.entite_id, numero, f.prospect_id, f.date, f.validite_jours, f.client_nom, f.client_adresse, f.client_tva, f.client_entite_id, f.bon_commande,
        JSON.stringify(f.lignes), JSON.stringify(f.frais), f.taux_tva, f.acompte, f.conditions, f.titre]);
    id = rows[0].id;
    if (f.prospect_id) await client.query("UPDATE prospects SET statut='devis_envoye' WHERE id=$1 AND statut IN ('a_contacter','en_discussion')", [f.prospect_id]);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
  flash(req, 'Devis enregistré.');
  res.redirect(`/devis/${id}`);
});

async function devisComplet(id) {
  const { rows } = await pool.query(`SELECT d.*, e.nom AS entite, e.facture_tva_intra, e.facture_adresse, e.facture_mention_tva, e.facture_banque,
      e.facture_penalites, e.facture_pied, (e.logo IS NOT NULL) AS a_logo, p.nom AS prospect_nom
    FROM devis d JOIN entites e ON e.id = d.entite_id LEFT JOIN prospects p ON p.id = d.prospect_id WHERE d.id=$1`, [id]);
  if (rows[0]) rows[0].totaux = totauxFacture(rows[0]);
  return rows[0];
}

app.get('/devis/:id', requireAuth, async (req, res) => {
  const f = await devisComplet(req.params.id);
  if (!f) return res.redirect('/devis');
  res.render('facture_vente', { f, impression: req.query.imprimer === '1', k: K_DEVIS });
});

app.get('/devis/:id/modifier', requireAuth, async (req, res) => {
  const f = await devisComplet(req.params.id);
  if (!f || f.statut === 'facture') return res.redirect(`/devis/${req.params.id}`);
  const { rows: e } = await pool.query('SELECT * FROM entites WHERE id=$1', [f.entite_id]);
  res.render('facture_vente_form', { f, entite: e[0], clients: await clientsConnus(), groupe: await groupe(), k: K_DEVIS });
});

app.post('/devis/:id', requireAuth, async (req, res) => {
  const f = factureDepuisForm(req.body || {});
  await pool.query(`UPDATE devis SET date=$1, client_nom=$2, client_adresse=$3, client_tva=$4, bon_commande=$5, lignes=$6, frais=$7,
      taux_tva=$8, acompte=$9, conditions=$10, client_entite_id=$11, validite_jours=$12, titre=$14 WHERE id=$13 AND statut <> 'facture'`,
    [f.date, f.client_nom, f.client_adresse, f.client_tva, f.bon_commande, JSON.stringify(f.lignes), JSON.stringify(f.frais),
      f.taux_tva, f.acompte, f.conditions, f.client_entite_id, f.validite_jours, req.params.id, f.titre]);
  res.redirect(`/devis/${req.params.id}`);
});

app.post('/devis/:id/statut', requireAuth, async (req, res) => {
  const st = (req.body || {}).statut;
  if (!['brouillon', 'envoye', 'accepte', 'refuse'].includes(st)) return res.redirect(`/devis/${req.params.id}`);
  const { rows } = await pool.query("UPDATE devis SET statut=$1 WHERE id=$2 AND statut <> 'facture' RETURNING prospect_id", [st, req.params.id]);
  const p = rows[0] && rows[0].prospect_id;
  if (p && st === 'accepte') await pool.query("UPDATE prospects SET statut='gagne' WHERE id=$1", [p]);
  if (p && st === 'refuse') await pool.query("UPDATE prospects SET statut='perdu' WHERE id=$1 AND NOT EXISTS (SELECT 1 FROM devis WHERE prospect_id=$1 AND statut IN ('envoye','accepte','facture'))", [p]);
  if (p && st === 'envoye') await pool.query("UPDATE prospects SET statut='devis_envoye' WHERE id=$1 AND statut IN ('a_contacter','en_discussion')", [p]);
  res.redirect(`/devis/${req.params.id}`);
});

app.post('/devis/:id/supprimer', requireAuth, async (req, res) => {
  await pool.query("DELETE FROM devis WHERE id=$1 AND statut='brouillon'", [req.params.id]);
  flash(req, 'Devis supprimé.');
  res.redirect('/devis');
});

// Devis → facture brouillon (mêmes client, lignes, TVA et conditions) ; le numéro de facture est attribué à l'émission.
app.post('/devis/:id/facturer', requireAuth, async (req, res) => {
  const d = await devisComplet(req.params.id);
  if (!d) return res.redirect('/devis');
  if (d.facture_id) return res.redirect(`/factures-vente/${d.facture_id}`);
  const { rows } = await pool.query(`INSERT INTO factures_vente (entite_id, date, client_nom, client_adresse, client_tva, bon_commande,
      lignes, frais, taux_tva, acompte, conditions, client_entite_id, devis_id, titre)
    VALUES ($1, CURRENT_DATE, $2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [d.entite_id, d.client_nom, d.client_adresse, d.client_tva, d.bon_commande, JSON.stringify(d.lignes), JSON.stringify(d.frais),
      d.taux_tva, d.acompte, d.conditions, d.client_entite_id, d.id, d.titre]);
  await pool.query("UPDATE devis SET statut='facture', facture_id=$1 WHERE id=$2", [rows[0].id, d.id]);
  if (d.prospect_id) await pool.query("UPDATE prospects SET statut='gagne' WHERE id=$1", [d.prospect_id]);
  flash(req, `Facture brouillon créée depuis le devis ${d.numero}. Vérifiez-la puis émettez-la.`);
  res.redirect(`/factures-vente/${rows[0].id}`);
});

app.get('/entites/:id/logo', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT logo, logo_type FROM entites WHERE id=$1', [req.params.id]);
  if (!rows[0] || !rows[0].logo) return res.status(404).send('');
  res.set('Content-Type', rows[0].logo_type || 'image/png');
  res.send(rows[0].logo);
});

// Période d'un exercice clos en `annee` pour une société commençant au mois `debut` (1 = année civile).
function periodeExercice(debut, annee) {
  const d = Number(debut) || 1;
  const pad = (n) => String(n).padStart(2, '0');
  if (d === 1) return { debut: `${annee}-01-01`, fin: `${annee}-12-31` };
  const finMois = d - 1;
  const dernier = new Date(Date.UTC(annee, finMois, 0)).getUTCDate();
  return { debut: `${annee - 1}-${pad(d)}-01`, fin: `${annee}-${pad(finMois)}-${pad(dernier)}` };
}
const frDate = (iso) => iso.split('-').reverse().join('/');

// ---------- investissements (immobilisations) ----------
// Amortissement linéaire au prorata des jours : base HT répartie de la mise en service sur la durée en années.
const JOUR = 864e5;
function amortissement(o, ref = new Date()) {
  const base = Number(o.montant_ttc) - Number(o.tva || 0);
  const debut = new Date(o.amort_debut || o.date_op);
  const ans = Number(o.amort_annees) || 0;
  if (!ans) return { base, debut, ans: null };
  const fin = new Date(debut); fin.setMonth(fin.getMonth() + Math.round(ans * 12));
  const duree = (fin - debut) / JOUR;
  const part = (a, b) => Math.max(0, (Math.min(b, fin) - Math.max(a, debut)) / JOUR) / duree * base;
  const cumul = Math.min(base, part(debut, new Date(ref.getTime() + JOUR)));
  return { base, debut, fin, ans, annuel: base / ans, cumul, vnc: base - cumul, pct: base ? cumul / base : 0, part };
}

const INVEST_SELECT = `SELECT o.id, o.date_op, o.libelle, o.tiers, o.montant_ttc, o.tva, o.amort_annees, o.amort_debut, o.invest_a_confirmer,
    o.entite_id, e.nom AS entite FROM operations o LEFT JOIN entites e ON e.id = o.entite_id
  WHERE o.investissement AND o.type = 'depense' AND NOT o.perso`;

app.get('/investissements', requireAdmin, async (req, res) => {
  const { entites } = await refs();
  const ent = Number(req.query.entite) || null;
  const ref = req.query.date ? new Date(req.query.date) : new Date();
  const { rows } = await pool.query(`${INVEST_SELECT} ${ent ? 'AND o.entite_id = $1' : ''} ORDER BY o.invest_a_confirmer DESC, o.date_op DESC`, ent ? [ent] : []);
  const an = ref.getFullYear(), d1 = new Date(an, 0, 1), d2 = new Date(an + 1, 0, 1);
  for (const o of rows) { o.a = amortissement(o, ref); o.dotationAn = o.a.ans ? o.a.part(d1, d2) : 0; }
  res.render('investissements', { rows, entites, ent, ref: ref.toISOString().slice(0, 10), an });
});

app.post('/investissements/:id', requireAdmin, async (req, res) => {
  const b = req.body || {};
  if (b.action === 'depense') {
    await pool.query('UPDATE operations SET investissement=FALSE, invest_a_confirmer=FALSE WHERE id=$1', [req.params.id]);
    flash(req, `Opération n° ${req.params.id} traitée en dépense.`);
  } else {
    const ans = Number(String(b.amort_annees || '').replace(',', '.'));
    await pool.query('UPDATE operations SET amort_annees=$2, amort_debut=COALESCE($3::date, date_op), invest_a_confirmer=FALSE WHERE id=$1',
      [req.params.id, Number.isFinite(ans) && ans > 0 ? ans : null, b.amort_debut || null]);
    flash(req, `Investissement n° ${req.params.id} enregistré.`);
  }
  res.redirect(`/investissements${req.query.entite ? `?entite=${Number(req.query.entite)}` : ''}`);
});

// Achats déjà enregistrés : repérage des investissements (proposés, à confirmer), en arrière-plan.
let reperageEnCours = false;
app.post('/admin/investissements/reperer', requireAdmin, async (req, res) => {
  const { rows } = await pool.query(`SELECT o.id, o.date_op::text AS date, o.tiers, o.libelle, c.nom AS categorie,
      ROUND(o.montant_ttc - COALESCE(o.tva, 0), 2) AS ht
    FROM operations o LEFT JOIN categories c ON c.id = o.categorie_id
    WHERE o.type = 'depense' AND NOT o.investissement AND NOT o.perso AND o.montant_ttc - COALESCE(o.tva, 0) >= 500
      AND COALESCE(c.nom, '') !~* 'loyer|salaire|imp[ôo]t|assurance|honoraire|banque|sous-traitance'
    ORDER BY o.id`);
  res.json({ a_examiner: rows.length, deja_en_cours: reperageEnCours });
  if (reperageEnCours) return;
  reperageEnCours = true;
  try {
    for (let i = 0; i < rows.length; i += 60) {
      const lot = rows.slice(i, i + 60);
      const trouves = await require('./analyse').reperesInvestissements(lot);
      for (const t of trouves) {
        if (!lot.some((o) => o.id === Number(t.id))) continue;
        await pool.query(`UPDATE operations SET investissement=TRUE, invest_a_confirmer=TRUE, amort_annees=COALESCE(amort_annees, $2), amort_debut=COALESCE(amort_debut, date_op)
          WHERE id=$1 AND NOT investissement`, [Number(t.id), Number(t.duree) > 0 ? Number(t.duree) : null]);
      }
    }
  } catch (e) { console.error('Repérage investissements :', e.message); } finally { reperageEnCours = false; }
});

// Compte de résultat : toutes les opérations enregistrées comptent, rapprochées ou non, y compris les paiements
// des fournisseurs en session annuelle (opération provisoire créée depuis le relevé, facture récupérée en fin d'année).
// Dès que la facture d'un de ces paiements est enregistrée à part, c'est elle qui compte : l'opération provisoire
// (même fournisseur, même société, même montant TTC, à 45 jours près) sort du décompte.
const SQL_PROVISOIRE_REMPLACEE = `(o.justif_attendu AND o.justif_data IS NULL AND o.fournisseur_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM operations fx WHERE fx.id <> o.id AND fx.fournisseur_id = o.fournisseur_id AND fx.entite_id IS NOT DISTINCT FROM o.entite_id
      AND fx.type = o.type AND fx.justif_data IS NOT NULL AND NOT fx.justif_attendu AND NOT fx.perso
      AND ABS(fx.montant_ttc - o.montant_ttc) < 0.01 AND ABS(fx.date_op - o.date_op) <= 45))`;
app.get('/resultat', requireAdmin, async (req, res) => {
  const { rows: entites } = await pool.query('SELECT id, nom, debut_exercice FROM entites ORDER BY nom');
  // Exercices proposés : clos l'année de chaque opération (ou l'année suivante pour les exercices décalés).
  const { rows: ans } = await pool.query(`SELECT DISTINCT a FROM (
      SELECT EXTRACT(YEAR FROM o.date_op)::int + CASE WHEN COALESCE(e.debut_exercice, 1) > 1
        AND EXTRACT(MONTH FROM o.date_op) >= e.debut_exercice THEN 1 ELSE 0 END AS a
      FROM operations o LEFT JOIN entites e ON e.id = o.entite_id) x ORDER BY a DESC`);
  const annees = ans.map((x) => x.a);
  // Dernier exercice choisi conservé (session) quand on revient sur la page sans en préciser un.
  if (Number(req.query.annee)) req.session.resultatAnnee = Number(req.query.annee);
  const annee = Number(req.query.annee) || req.session.resultatAnnee || annees[0] || new Date().getFullYear();
  const periodes = entites.map((e) => ({ id: e.id, ...periodeExercice(e.debut_exercice, annee) }));
  periodes.push({ id: 0, ...periodeExercice(1, annee) });
  for (const e of entites) {
    const p = periodes.find((x) => x.id === e.id);
    e.periode = `${frDate(p.debut)} – ${frDate(p.fin)}`;
    e.exercice = e.debut_exercice > 1 ? `${annee - 1}-${annee}` : String(annee);
  }
  const P = [periodes.map((p) => p.id), periodes.map((p) => p.debut), periodes.map((p) => p.fin)];
  const cte = `WITH p AS (SELECT * FROM unnest($1::int[], $2::date[], $3::date[]) AS t(id, debut, fin))`;
  const { rows } = await pool.query(`${cte}
    SELECT o.type, COALESCE(c.nom, 'Non classé') AS categorie, o.entite_id,
      SUM(o.montant_ttc - COALESCE(o.tva, 0)) AS ht
    FROM operations o LEFT JOIN categories c ON c.id = o.categorie_id
      JOIN p ON p.id = COALESCE(o.entite_id, 0) AND o.date_op BETWEEN p.debut AND p.fin
    WHERE NOT o.perso AND NOT o.investissement AND NOT ${SQL_PROVISOIRE_REMPLACEE}
    GROUP BY 1, 2, 3`, P);
  // Investissements : pas en charge l'année d'achat, mais la dotation aux amortissements de chaque exercice.
  const { rows: inv } = await pool.query(INVEST_SELECT);
  for (const o of inv) {
    const a = amortissement(o);
    if (!a.ans) continue;
    const p = periodes.find((x) => x.id === (o.entite_id || 0));
    if (!p) continue;
    const d = a.part(new Date(p.debut), new Date(new Date(p.fin).getTime() + JOUR));
    if (d > 0.005) rows.push({ type: 'depense', categorie: 'Dotations aux amortissements', entite_id: o.entite_id, ht: d });
  }
  // Mouvements bancaires de l'exercice sans opération (pas encore rapprochés) : non compris, signalés à part.
  const { rows: nr } = await pool.query(`${cte}
    SELECT c.entite_id, SUM(l.montant) FILTER (WHERE l.montant > 0) AS entrees, SUM(-l.montant) FILTER (WHERE l.montant < 0) AS sorties
    FROM lignes l JOIN comptes c ON c.id = l.compte_id JOIN p ON p.id = COALESCE(c.entite_id, 0) AND l.date_op BETWEEN p.debut AND p.fin
    WHERE l.operation_id IS NULL AND l.releve_carte_id IS NULL AND l.total_carte IS NULL AND NOT l.ignoree AND l.note_frais_id IS NULL AND NOT l.intergroup
    GROUP BY 1`, P);
  const bloc = (type) => {
    const cats = {};
    for (const r of rows.filter((x) => x.type === type)) {
      cats[r.categorie] = cats[r.categorie] || {};
      cats[r.categorie][r.entite_id || 0] = (cats[r.categorie][r.entite_id || 0] || 0) + Number(r.ht);
    }
    return Object.entries(cats).map(([nom, v]) => ({ nom, v })).sort((a, b) =>
      Object.values(b.v).reduce((s, x) => s + x, 0) - Object.values(a.v).reduce((s, x) => s + x, 0));
  };
  // Dus de trésorerie : dépense d'une société payée depuis le compte d'une autre (ou recette encaissée sur le compte d'une
  // autre) → la première doit le montant à la seconde. Avance CC : la société doit à l'associé. Cumul à la fin de l'exercice.
  const finMax = periodes.map((p) => p.fin).sort().pop();
  const { rows: dus } = await pool.query(`
    SELECT o.entite_id AS doit, c.entite_id AS a, SUM(CASE WHEN o.type = 'depense' THEN o.montant_ttc ELSE -o.montant_ttc END) AS montant
    FROM operations o JOIN lignes l ON l.operation_id = o.id JOIN comptes c ON c.id = l.compte_id
    WHERE o.entite_id IS NOT NULL AND c.entite_id IS NOT NULL AND o.entite_id <> c.entite_id AND o.date_op <= $1::date
    GROUP BY 1, 2
    UNION ALL
    SELECT o.entite_id, -1, SUM(o.montant_ttc) FROM operations o
    WHERE o.paiement LIKE 'Avance CC%' AND o.type = 'depense' AND o.entite_id IS NOT NULL AND o.date_op <= $1::date
    GROUP BY 1`, [finMax]);
  // Solde net par paire : positif = la société de la colonne est créancière de la contrepartie.
  const soldes = {};
  for (const d of dus) {
    const m = Number(d.montant);
    soldes[d.doit] = soldes[d.doit] || {}; soldes[d.doit][d.a] = (soldes[d.doit][d.a] || 0) - m;
    if (d.a !== -1) { soldes[d.a] = soldes[d.a] || {}; soldes[d.a][d.doit] = (soldes[d.a][d.doit] || 0) + m; }
  }
  res.render('resultat', { annee, soldes, annees, entites, finMax: frDate(finMax), revenus: bloc('recette'), couts: bloc('depense'),
    nonRappro: Object.fromEntries(nr.map((x) => [x.entite_id || 0, { entrees: Number(x.entrees || 0), sorties: Number(x.sorties || 0) }])) });
});

// Détail d'un montant du compte de résultat : opérations (ou dotations) d'une catégorie, d'une société, d'un exercice.
app.get('/resultat/detail', requireAdmin, async (req, res) => {
  const { rows: entites } = await pool.query('SELECT id, nom, debut_exercice FROM entites ORDER BY nom');
  const annee = Number(req.query.annee) || new Date().getFullYear();
  const type = req.query.type === 'recette' ? 'recette' : 'depense';
  const categorie = req.query.categorie || '';
  const entite = req.query.entite === undefined || req.query.entite === '' ? null : Number(req.query.entite);
  const periodes = entites.map((e) => ({ id: e.id, ...periodeExercice(e.debut_exercice, annee) }));
  periodes.push({ id: 0, ...periodeExercice(1, annee) });
  const choisies = periodes.filter((p) => entite === null || p.id === entite);
  const P = [choisies.map((p) => p.id), choisies.map((p) => p.debut), choisies.map((p) => p.fin)];
  const nomEnt = (id) => (entites.find((e) => e.id === id) || {}).nom || 'Société inconnue';
  let lignes = [];
  if (categorie !== 'Dotations aux amortissements') {
    const { rows } = await pool.query(`WITH p AS (SELECT * FROM unnest($1::int[], $2::date[], $3::date[]) AS t(id, debut, fin))
      SELECT o.id, o.date_op, o.tiers, o.libelle, o.numero_facture, o.entite_id, o.montant_ttc - COALESCE(o.tva, 0) AS ht, o.montant_ttc,
        COALESCE(c.nom, 'Non classé') AS categorie
      FROM operations o LEFT JOIN categories c ON c.id = o.categorie_id
        JOIN p ON p.id = COALESCE(o.entite_id, 0) AND o.date_op BETWEEN p.debut AND p.fin
      WHERE NOT o.perso AND NOT o.investissement AND NOT ${SQL_PROVISOIRE_REMPLACEE} AND o.type = $4 AND ($5 = '' OR COALESCE(c.nom, 'Non classé') = $5)
      ORDER BY o.date_op, o.id`, [...P, type, categorie]);
    lignes = rows.map((o) => ({ ...o, ht: Number(o.ht), societe: nomEnt(o.entite_id || 0), href: `/operations/${o.id}/edit` }));
  }
  if (type === 'depense' && (!categorie || categorie === 'Dotations aux amortissements')) {
    const { rows: inv } = await pool.query(INVEST_SELECT);
    for (const o of inv) {
      const a = amortissement(o);
      const p = choisies.find((x) => x.id === (o.entite_id || 0));
      if (!a.ans || !p) continue;
      const d = a.part(new Date(p.debut), new Date(new Date(p.fin).getTime() + JOUR));
      if (d > 0.005) lignes.push({ id: o.id, date_op: new Date(p.fin), tiers: o.tiers, libelle: `Dotation aux amortissements — ${o.libelle || ''}`,
        entite_id: o.entite_id, ht: d, montant_ttc: null, categorie: 'Dotations aux amortissements', societe: nomEnt(o.entite_id || 0), href: `/operations/${o.id}/edit` });
    }
  }
  const total = lignes.reduce((s, l) => s + l.ht, 0);
  const titre = `${type === 'recette' ? 'Revenus' : 'Coûts'}${categorie ? ' — ' + categorie : ''} — ${entite === null ? 'toutes sociétés' : nomEnt(entite)} — exercice clos en ${annee}`;
  res.render('resultat_detail', { titre, lignes, total, annee });
});

// ---------- intergroup : trésorerie d'une société à l'autre (toutes années) ----------
// Chaque mouvement donne « débiteur doit montant à créancier » ; le solde net par paire dit qui doit combien à qui.
const { MOTIFS_ENTITES } = require('./intergroup');
app.get('/intergroup', requireAdmin, async (req, res) => {
  const { entites } = await refs();
  const parNom = Object.fromEntries(entites.map((e) => [e.nom, e.id]));
  // Memmi est une société traitée ici ; les anciens documents « C'est pour Memmi » sont rattachés à elle.
  const MEMMI = parNom.Memmi;
  const nom = (id) => (id === -1 ? 'Associé (compte courant)' : (entites.find((e) => e.id === id) || {}).nom || '?');
  const mvts = [];
  // 1. Dépense / recette d'une société passée par le compte bancaire d'une autre.
  const { rows: croises } = await pool.query(`SELECT o.id, o.type, o.date_op, o.tiers, o.libelle, o.montant_ttc, o.entite_id, c.entite_id AS cpt_entite,
      c.banque, c.numero FROM operations o JOIN lignes l ON l.operation_id = o.id JOIN comptes c ON c.id = l.compte_id
    WHERE o.entite_id IS NOT NULL AND c.entite_id IS NOT NULL AND o.entite_id <> c.entite_id`);
  for (const o of croises) {
    const dep = o.type === 'depense';
    mvts.push({ date: o.date_op, nature: dep ? 'Dépense payée par une autre société' : 'Recette encaissée par une autre société',
      texte: `${o.tiers || o.libelle} — ${dep ? 'payée' : 'encaissée'} sur ${o.banque} …${o.numero || '?'}`,
      debiteur: dep ? o.entite_id : o.cpt_entite, creancier: dep ? o.cpt_entite : o.entite_id, montant: Number(o.montant_ttc), href: `/operations/${o.id}/edit`, ref: `n° ${o.id}` });
  }
  // 2. Avance en compte courant : la société doit à l'associé.
  const { rows: cc } = await pool.query(`SELECT id, date_op, tiers, libelle, montant_ttc, entite_id FROM operations
    WHERE paiement LIKE 'Avance CC%' AND type = 'depense' AND entite_id IS NOT NULL`);
  for (const o of cc) mvts.push({ date: o.date_op, nature: 'Avance en compte courant', texte: o.tiers || o.libelle,
    debiteur: o.entite_id, creancier: -1, montant: Number(o.montant_ttc), href: `/operations/${o.id}/edit`, ref: `n° ${o.id}` });
  // 2 bis. Dépense personnelle payée par une société : l'associé doit la somme à la société.
  const { rows: perso } = await pool.query(`SELECT id, date_op, tiers, libelle, montant_ttc, entite_id FROM operations
    WHERE perso AND type = 'depense' AND entite_id IS NOT NULL`);
  for (const o of perso) mvts.push({ date: o.date_op, nature: 'Dépense personnelle payée par la société', texte: o.tiers || o.libelle,
    debiteur: -1, creancier: o.entite_id, montant: Number(o.montant_ttc), href: `/operations/${o.id}/edit`, ref: `n° ${o.id}` });
  // 2 ter. Remboursement par l'associé : virement reçu à son nom (sans opération rattachée).
  const { rows: rembs } = await pool.query(`SELECT l.id, l.date_op, l.libelle, l.montant, c.entite_id, c.banque, c.numero, c.id AS compte_id
    FROM lignes l JOIN comptes c ON c.id = l.compte_id WHERE c.entite_id IS NOT NULL AND l.operation_id IS NULL AND l.montant > 0
      AND l.libelle ~* '(EMMANUEL\\s+NIZARD|NIZARD\\s+EMMANUEL|M\\.?\\s+NIZARD)'`);
  for (const l of rembs) mvts.push({ date: l.date_op, nature: "Apport de l'associé", texte: `${l.libelle} (${l.banque} …${l.numero || '?'})`,
    debiteur: l.entite_id, creancier: -1, montant: Number(l.montant), href: `/rapprochement?compte=${l.compte_id}`, ref: 'relevé' });
  // 2 ter bis. Remboursement du compte courant à l'associé (virement sortant marqué « Remboursement CC ») : réduit ce que la société lui doit.
  const { rows: rembCC } = await pool.query(`SELECT l.id, l.date_op, l.libelle, l.montant, c.entite_id, c.banque, c.numero, c.id AS compte_id
    FROM lignes l JOIN comptes c ON c.id = l.compte_id WHERE c.entite_id IS NOT NULL AND l.operation_id IS NULL AND l.montant < 0
      AND l.tag ~* '^Remboursement CC'`);
  for (const l of rembCC) mvts.push({ date: l.date_op, nature: 'Remboursement du compte courant', texte: `${l.libelle} (${l.banque} …${l.numero || '?'})${/\?/.test(l.tag || '') ? ' — à confirmer' : ''}`,
    debiteur: -1, creancier: l.entite_id, montant: Math.abs(Number(l.montant)), href: `/rapprochement?compte=${l.compte_id}`, ref: `L${l.id}` });
  // 2 ter ter. Mouvements saisis à la main (virement absent des relevés chargés).
  const { rows: manuels } = await pool.query('SELECT * FROM mouvements_manuels');
  for (const m of manuels) mvts.push({ date: m.date, nature: m.nature, texte: m.libelle || '', debiteur: m.debiteur, creancier: m.creancier,
    montant: Number(m.montant), href: '', ref: 'saisi' });
  // 2 quater. Dépense payée par une de nos sociétés pour Memmi (document envoyé « C'est pour Memmi ») : Memmi doit.
  const { rows: pourMemmi } = await pool.query(`SELECT l.id, l.date_op, l.libelle, l.montant, c.entite_id, c.banque, c.numero, c.id AS compte_id
    FROM lignes l JOIN comptes c ON c.id = l.compte_id WHERE c.entite_id IS NOT NULL AND l.hors_destination ~* 'memmi'`);
  for (const l of pourMemmi) mvts.push({ date: l.date_op, nature: 'Dépense payée pour Memmi', texte: `${l.libelle} (${l.banque} …${l.numero || '?'})`,
    debiteur: Number(l.montant) < 0 ? MEMMI : l.entite_id, creancier: Number(l.montant) < 0 ? l.entite_id : MEMMI, montant: Math.abs(Number(l.montant)),
    href: `/rapprochement?compte=${l.compte_id}`, ref: 'relevé' });
  // 3. Virements entre comptes du groupe (libellé citant une autre société), sans opération rattachée.
  const { rows: virs } = await pool.query(`SELECT l.id, l.date_op, l.libelle, l.montant, l.intergroup_entite_id, c.entite_id, c.banque, c.numero, c.id AS compte_id
    FROM lignes l JOIN comptes c ON c.id = l.compte_id WHERE c.entite_id IS NOT NULL AND l.operation_id IS NULL AND l.note_frais_id IS NULL
      AND l.total_carte IS NULL AND l.hors_destination IS NULL ORDER BY l.date_op`);
  const virements = [];
  for (const l of virs) {
    const m = l.intergroup_entite_id ? [null, nom(l.intergroup_entite_id)]
      : MOTIFS_ENTITES.find(([re, n]) => re.test(l.libelle) && parNom[n] && parNom[n] !== l.entite_id);
    if (!m) continue;
    const autre = l.intergroup_entite_id || parNom[m[1]], montant = Math.abs(Number(l.montant));
    // Sortie du compte de X vers Y : Y doit à X. Entrée sur le compte de X venant de Y : X doit à Y.
    const [debiteur, creancier] = Number(l.montant) < 0 ? [autre, l.entite_id] : [l.entite_id, autre];
    virements.push({ date: l.date_op, nature: 'Virement entre sociétés', texte: `${l.libelle} (${l.banque} …${l.numero || '?'})`,
      debiteur, creancier, montant, href: `/rapprochement?compte=${l.compte_id}`, ref: 'relevé', sortie: Number(l.montant) < 0 });
  }
  // Un même virement vu sur les deux comptes (sortie et entrée, à 5 jours près) n'est compté qu'une fois.
  for (const v of virements) {
    if (!v.sortie && virements.some((s) => s.sortie && !s.apparie && s.debiteur === v.debiteur && s.creancier === v.creancier
      && Math.abs(s.montant - v.montant) < 0.01 && Math.abs(s.date - v.date) <= 5 * 864e5 && (s.apparie = true))) continue;
    mvts.push(v);
  }
  // Soldes à la dernière clôture (bilans) : point de départ de chaque paire ; seuls les mouvements postérieurs s'y ajoutent.
  const cle = (x, y) => [x, y].sort((p, q) => p - q).join('|');
  const { rows: ouv } = await pool.query('SELECT * FROM soldes_ouverture');
  const clotures = {};
  for (const o of ouv) {
    const k = cle(o.debiteur, o.creancier);
    if (!clotures[k] || o.date_cloture > clotures[k]) clotures[k] = o.date_cloture;
  }
  for (let i = mvts.length - 1; i >= 0; i--) {
    const d = clotures[cle(mvts[i].debiteur, mvts[i].creancier)];
    if (d && mvts[i].date <= d) mvts.splice(i, 1);
  }
  for (const o of ouv) mvts.push({ date: o.date_cloture, nature: `Solde à la clôture du ${o.date_cloture.toLocaleDateString('fr-FR')}`,
    texte: o.source || '', debiteur: o.debiteur, creancier: o.creancier, montant: Number(o.montant), href: '', ref: 'bilan', ouverture: true });
  mvts.sort((a, b) => b.date - a.date);
  // Solde net par paire de sociétés.
  const paires = {};
  for (const m of mvts) {
    const [a, b] = [m.debiteur, m.creancier].sort((x, y) => x - y);
    const k = `${a}|${b}`; paires[k] = paires[k] || { a, b, net: 0, n: 0 };
    paires[k].net += m.debiteur === a ? m.montant : -m.montant; paires[k].n++;
  }
  const soldes = Object.values(paires).filter((p) => Math.abs(p.net) >= 0.01).map((p) => p.net > 0
    ? { debiteur: nom(p.a), creancier: nom(p.b), montant: p.net, n: p.n, cle: `${p.a}|${p.b}` }
    : { debiteur: nom(p.b), creancier: nom(p.a), montant: -p.net, n: p.n, cle: `${p.a}|${p.b}` }).sort((x, y) => y.montant - x.montant);
  const paire = req.query.paire || '';
  const liste = mvts.filter((m) => !paire || [m.debiteur, m.creancier].sort((x, y) => x - y).join('|') === paire)
    .map((m) => ({ ...m, de: nom(m.debiteur), a: nom(m.creancier) }));
  res.render('intergroup', { soldes, liste, paire });
});

// ---------- administration ----------
app.get('/admin', requireAdmin, async (req, res) => {
  const { rows: societes } = await pool.query(`SELECT id, nom, debut_exercice, facture_prefixe, facture_prochain, facture_tva_intra, facture_adresse,
      facture_mention_tva, facture_banque, facture_conditions, facture_penalites, facture_pied, (logo IS NOT NULL) AS a_logo,
      EXISTS (SELECT 1 FROM factures_vente f WHERE f.entite_id = entites.id AND f.statut = 'emise') AS a_factures
    FROM entites ORDER BY nom`);
  res.render('admin', { societes, comptes: await listeComptes(), destinations: await destinationsHors(), ...(await refs()) });
});

// ---------- utilisateurs (profil admin uniquement) ----------
app.get('/utilisateurs', requireAdmin, async (req, res) => {
  const { rows: users } = await pool.query('SELECT id, nom, email, is_admin, created_at, password_hash IS NULL AS invite, invitation_expire FROM users ORDER BY nom');
  res.render('utilisateurs', { users });
});

app.post('/admin/users/:id/profil', requireAdmin, async (req, res) => {
  if (Number(req.params.id) === req.session.user.id) {
    flash(req, 'Vous ne pouvez pas changer votre propre profil.', 'err');
    return res.redirect('/utilisateurs');
  }
  await pool.query('UPDATE users SET is_admin=$1 WHERE id=$2', [req.body.profil === 'admin', req.params.id]);
  flash(req, 'Profil modifié.');
  res.redirect('/utilisateurs');
});

// Création d'un utilisateur : pas de mot de passe saisi par l'admin, un lien d'invitation lui est envoyé par email
// (valable 7 jours) pour qu'il choisisse le sien.
const hashJeton = (j) => crypto.createHash('sha256').update(j).digest('hex');
async function inviter(req, userId) {
  const jeton = crypto.randomBytes(32).toString('base64url');
  const { rows } = await pool.query(`UPDATE users SET invitation_hash=$1, invitation_expire=NOW() + INTERVAL '7 days'
    WHERE id=$2 RETURNING nom, email`, [hashJeton(jeton), userId]);
  const lien = `https://${req.get('host')}/invitation/${jeton}`;
  try {
    const { t, user } = expediteur();
    await t.sendMail({ from: `Compta BMG <${user}>`, to: rows[0].email, subject: 'Votre accès à la compta',
      text: `Bonjour ${rows[0].nom},\n\n${req.session.user.nom} vous a créé un accès au logiciel de comptabilité.\n`
        + `Choisissez votre mot de passe en ouvrant ce lien (valable 7 jours) :\n\n${lien}\n\n`
        + `Vous vous connecterez ensuite avec votre email : ${rows[0].email}\n` });
    return { envoye: true, lien };
  } catch (e) {
    return { envoye: false, lien, erreur: e.message };
  }
}

app.post('/admin/users', requireAdmin, async (req, res) => {
  const { nom, email } = req.body;
  const is_admin = req.body.profil === 'admin';
  if (!nom || !email) { flash(req, 'Nom et email requis.', 'err'); return res.redirect('/utilisateurs'); }
  let id;
  try {
    ({ rows: [{ id }] } = await pool.query('INSERT INTO users (nom, email, password_hash, is_admin) VALUES ($1, lower($2), NULL, $3) RETURNING id',
      [nom.trim(), email.trim(), !!is_admin]));
  } catch (e) {
    flash(req, 'Cet email existe déjà.', 'err');
    return res.redirect('/utilisateurs');
  }
  const r = await inviter(req, id);
  flash(req, r.envoye ? `Utilisateur ${nom} créé : un lien pour choisir son mot de passe lui a été envoyé à ${email}.`
    : `Utilisateur ${nom} créé, mais l'email n'a pas pu partir (${r.erreur}). Transmettez-lui ce lien : ${r.lien}`, r.envoye ? undefined : 'err');
  res.redirect('/utilisateurs');
});

app.post('/admin/users/:id/invitation', requireAdmin, async (req, res) => {
  const { rows } = await pool.query('SELECT nom, email FROM users WHERE id=$1', [req.params.id]);
  if (!rows[0]) return res.redirect('/utilisateurs');
  const r = await inviter(req, Number(req.params.id));
  flash(req, r.envoye ? `Invitation renvoyée à ${rows[0].email}.` : `L'email n'a pas pu partir (${r.erreur}). Lien : ${r.lien}`, r.envoye ? undefined : 'err');
  res.redirect('/utilisateurs');
});

async function utilisateurInvite(jeton) {
  const { rows } = await pool.query('SELECT id, nom, email, is_admin FROM users WHERE invitation_hash=$1 AND invitation_expire > NOW()', [hashJeton(String(jeton))]);
  return rows[0];
}
app.get('/invitation/:jeton', async (req, res) => {
  const u = await utilisateurInvite(req.params.jeton);
  res.render('invitation', { u, jeton: req.params.jeton, error: u ? null : 'Ce lien n\'est plus valable. Demandez une nouvelle invitation.' });
});
app.post('/invitation/:jeton', async (req, res) => {
  const u = await utilisateurInvite(req.params.jeton);
  if (!u) return res.render('invitation', { u: null, jeton: '', error: 'Ce lien n\'est plus valable. Demandez une nouvelle invitation.' });
  const { password, confirmation } = req.body;
  if (!password || password.length < 8 || password !== confirmation) {
    return res.render('invitation', { u, jeton: req.params.jeton, error: password !== confirmation ? 'Les deux mots de passe sont différents.' : 'Mot de passe : 8 caractères minimum.' });
  }
  await pool.query('UPDATE users SET password_hash=$1, invitation_hash=NULL, invitation_expire=NULL WHERE id=$2', [await bcrypt.hash(password, 12), u.id]);
  req.session.regenerate(() => {
    req.session.user = { id: u.id, nom: u.nom, email: u.email, is_admin: u.is_admin };
    res.redirect('/');
  });
});

app.post('/admin/users/:id/password', requireAdmin, async (req, res) => {
  const { password } = req.body;
  if (!password || password.length < 8) { flash(req, 'Mot de passe : 8 caractères minimum.', 'err'); return res.redirect('/utilisateurs'); }
  await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2', [await bcrypt.hash(password, 12), req.params.id]);
  flash(req, 'Mot de passe modifié.');
  res.redirect('/utilisateurs');
});

app.post('/admin/users/:id/delete', requireAdmin, async (req, res) => {
  if (Number(req.params.id) === req.session.user.id) { flash(req, 'Vous ne pouvez pas supprimer votre propre compte.', 'err'); return res.redirect('/utilisateurs'); }
  await pool.query('UPDATE operations SET created_by=NULL WHERE created_by=$1', [req.params.id]);
  await pool.query('DELETE FROM users WHERE id=$1', [req.params.id]);
  flash(req, 'Utilisateur supprimé.');
  res.redirect('/utilisateurs');
});

app.post('/admin/entites', requireAdmin, async (req, res) => {
  if (req.body.nom) await pool.query('INSERT INTO entites (nom) VALUES ($1) ON CONFLICT DO NOTHING', [req.body.nom.trim()]);
  res.redirect('/admin');
});

app.post('/admin/moyens', requireAdmin, async (req, res) => {
  const coches = new Set([].concat(req.body.m || []));
  const { rows } = await pool.query('SELECT entite_id, paiement FROM moyens_entite');
  for (const r of rows) {
    await pool.query('UPDATE moyens_entite SET actif=$1 WHERE entite_id=$2 AND paiement=$3',
      [coches.has(`${r.entite_id}|${r.paiement}`), r.entite_id, r.paiement]);
  }
  flash(req, 'Moyens de paiement mis à jour.');
  res.redirect('/admin');
});

app.post('/admin/categories', requireAdmin, async (req, res) => {
  if (req.body.nom) await pool.query('INSERT INTO categories (nom) VALUES ($1) ON CONFLICT DO NOTHING', [req.body.nom.trim()]);
  res.redirect('/admin');
});

// ---------- compte ----------
app.post('/compte/password', requireAuth, async (req, res) => {
  const { actuel, nouveau } = req.body;
  const { rows } = await pool.query('SELECT password_hash FROM users WHERE id=$1', [req.session.user.id]);
  if (!rows[0] || !(await bcrypt.compare(actuel || '', rows[0].password_hash))) {
    flash(req, 'Mot de passe actuel incorrect.', 'err');
  } else if (!nouveau || nouveau.length < 8) {
    flash(req, 'Nouveau mot de passe : 8 caractères minimum.', 'err');
  } else {
    await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2', [await bcrypt.hash(nouveau, 12), req.session.user.id]);
    flash(req, 'Mot de passe modifié.');
  }
  res.redirect('/compte');
});
app.get('/compte', requireAuth, (req, res) => res.render('compte'));

// ---------- Pennylane : envoi des factures de vente et des achats au comptable ----------
let navigateurPdf = null;
async function pdfFacture(f) {
  const html = await new Promise((ok, ko) => app.render('facture_vente', { f, impression: true, pdf: true, fmt, user: null },
    (e, h) => (e ? ko(e) : ok(h))));
  const css = fs.readFileSync(path.join(__dirname, 'public', 'facture.css'), 'utf8');
  let page = html.replace(/<link rel="stylesheet" href="\/static\/facture.css">/, `<style>${css}</style>`);
  if (f.a_logo) {
    const { rows } = await pool.query('SELECT logo, logo_type FROM entites WHERE id=$1', [f.entite_id]);
    page = page.replace(`/entites/${f.entite_id}/logo`, `data:${rows[0].logo_type || 'image/png'};base64,${rows[0].logo.toString('base64')}`);
  }
  if (!navigateurPdf) {
    const chromium = require('@sparticuz/chromium');
    const puppeteer = require('puppeteer-core');
    navigateurPdf = puppeteer.launch({ args: chromium.args, executablePath: await chromium.executablePath(), headless: true });
  }
  const nav = await navigateurPdf;
  const p = await nav.newPage();
  try {
    await p.setContent(page, { waitUntil: 'networkidle0', timeout: 30000 });
    return Buffer.from(await p.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true }));
  } finally { await p.close(); }
}
const depsPennylane = { factureVente, pdfFacture };

app.get('/factures-vente/:id/pdf', requireAuth, async (req, res) => {
  const f = await factureVente(req.params.id);
  if (!f) return res.status(404).send('');
  const pdf = await pdfFacture(f);
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `inline; filename="Facture ${f.numero || 'brouillon'}.pdf"`);
  res.send(pdf);
});

// Dépose le PDF d'une facture sur une URL d'envoi temporaire du connecteur email (pour le joindre à un email).
app.post('/factures-vente/:id/pdf-vers', requireAdmin, async (req, res) => {
  const url = String(req.body.url || req.query.url || '');
  if (!/^https:\/\/memmi-mail-mcp-[a-z0-9]+\.herokuapp\.com\/u\/[\w-]+$/.test(url)) return res.status(400).json({ erreur: 'URL non autorisée' });
  const f = await factureVente(req.params.id);
  if (!f) return res.status(404).json({ erreur: 'facture introuvable' });
  const pdf = await pdfFacture(f);
  const r = await fetch(url, { method: 'PUT', body: pdf });
  res.status(r.ok ? 200 : 502).json({ statut: r.status, reponse: (await r.text()).slice(0, 300) });
});

app.post('/factures-vente/:id/pennylane', requireAuth, async (req, res) => {
  try {
    const r = await pennylane.envoyerVente(Number(req.params.id), depsPennylane, { forcer: (req.body || {}).forcer === '1' || req.query.forcer === '1' });
    flash(req, r.deja ? 'Cette facture est déjà dans Pennylane.' : 'Facture envoyée à Pennylane.');
  } catch (e) { flash(req, e.message, 'err'); }
  res.redirect(`/factures-vente/${Number(req.params.id)}`);
});

app.get('/pennylane', requireAuth, async (req, res) => {
  const { rows: entites } = await pool.query('SELECT id, nom FROM entites WHERE id = ANY($1) ORDER BY nom', [Object.keys(pennylane.CODES).map(Number)]);
  const societes = [];
  for (const e of entites) {
    const s = { ...e, actif: !!pennylane.token(e.id) };
    if (s.actif) {
      try { s.me = await pennylane.moi(e.id); } catch (err) { s.erreur = err.message; }
      const { rows: ventes } = await pool.query(`SELECT f.id, f.numero, f.date, f.client_nom, pe.statut, pe.erreur, pe.envoye_le
        FROM factures_vente f LEFT JOIN pennylane_envois pe ON pe.type='vente' AND pe.objet_id=f.id
        WHERE f.entite_id=$1 AND f.statut NOT IN ('brouillon', 'annulee') AND f.numero IS NOT NULL ORDER BY f.date, f.id`, [e.id]);
      s.ventes = ventes;
      const achats = await pennylane.achatsCandidats(e.id);
      s.achats = { total: achats.length, envoye: achats.filter((a) => a.pl_statut === 'envoye').length,
        deja: achats.filter((a) => a.pl_statut === 'deja').length, erreur: achats.filter((a) => a.pl_statut === 'erreur').length };
    }
    societes.push(s);
  }
  res.render('pennylane', { societes, travail: pennylane.etat() });
});

app.post('/pennylane/ventes', requireAuth, async (req, res) => {
  const ids = [].concat(req.body.ids || []).map(Number).filter(Boolean);
  if (!ids.length) flash(req, 'Aucune facture sélectionnée.', 'err');
  else if (!pennylane.envoyerVentes(ids, depsPennylane)) flash(req, 'Un envoi est déjà en cours.', 'err');
  else flash(req, `Envoi de ${ids.length} facture(s) de vente lancé.`);
  res.redirect('/pennylane');
});

app.get('/pennylane/achats/:entite', requireAuth, async (req, res) => {
  const entiteId = Number(req.params.entite);
  const { rows: e } = await pool.query('SELECT id, nom FROM entites WHERE id=$1', [entiteId]);
  if (!e[0] || !pennylane.token(entiteId)) return res.redirect('/pennylane');
  let verif = null, erreur = null;
  try { verif = await pennylane.verifierAchats(entiteId); } catch (err) { erreur = err.message; }
  const { rows: faits } = await pool.query(`SELECT pe.*, o.date_op, o.libelle, o.tiers, o.montant_ttc FROM pennylane_envois pe
    JOIN operations o ON o.id = pe.objet_id WHERE pe.type='achat' AND pe.entite_id=$1 ORDER BY pe.envoye_le DESC LIMIT 300`, [entiteId]);
  res.render('pennylane_achats', { entite: e[0], verif, erreur, faits, travail: pennylane.etat() });
});

app.post('/pennylane/achats/:entite', requireAuth, async (req, res) => {
  const entiteId = Number(req.params.entite);
  const ids = [].concat(req.body.ids || []).map(Number).filter(Boolean);
  if (!ids.length) flash(req, 'Aucun achat sélectionné.', 'err');
  else if (!pennylane.envoyerAchats(entiteId, ids)) flash(req, 'Un envoi est déjà en cours.', 'err');
  else flash(req, `Envoi de ${ids.length} achat(s) lancé : ceux déjà présents dans Pennylane sont sautés.`);
  res.redirect(`/pennylane/achats/${entiteId}`);
});

boite.demarrer({ mettreEnFile });

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).send('Erreur serveur');
});

}

const port = process.env.PORT || 3000;
init().then(sessionSecret).then((secret) => {
  setupSession(secret);
  registerRoutes();
  app.listen(port, () => console.log(`compta-app sur le port ${port}`));
})
  .catch((e) => { console.error('Init DB échouée', e); process.exit(1); });
