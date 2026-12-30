// Envoi des factures de vente et des factures d'achat vers Pennylane (API Entreprise v2).
// Un token par société, dans les variables d'environnement Heroku : PENNYLANE_TOKEN_LMF, _SAN, _BMG
// (ou PENNYLANE_TOKEN_<id de la société>).
const pool = require('./db').pool;

const BASE = 'https://app.pennylane.com/api/external/v2';
const CODES = { 2: 'BMG', 3: 'LMF', 4: 'SAN' };

function token(entiteId) {
  return process.env[`PENNYLANE_TOKEN_${CODES[entiteId] || ''}`] || process.env[`PENNYLANE_TOKEN_${entiteId}`] || null;
}
const societesActives = () => Object.keys(CODES).map(Number).filter(token);

const attendre = (ms) => new Promise((r) => setTimeout(r, ms));
const r2 = (x) => Math.round(Number(x) * 100) / 100;
const m = (x) => r2(x).toFixed(2);
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase()
  .replace(/\b(SAS|SARL|SA|SASU|EURL|SCI|SELARL|SNC|S A R L|S A S)\b/g, '').replace(/[^A-Z0-9]/g, '');
const deux = (n) => String(n).padStart(2, '0');
// Les colonnes DATE arrivent en Date à minuit heure locale : on lit les composantes locales.
const jour = (d) => (d instanceof Date ? `${d.getFullYear()}-${deux(d.getMonth() + 1)}-${deux(d.getDate())}` : String(d).slice(0, 10));
const plusJours = (d, n) => { const x = new Date(jour(d) + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

class ErreurPennylane extends Error {
  constructor(status, corps) {
    const detail = corps && (corps.error || corps.message || (corps.errors && JSON.stringify(corps.errors))) || JSON.stringify(corps || '');
    const droit = status === 403 ? ' (droit manquant sur le token : demander au comptable d\'ajouter le scope nécessaire)' : '';
    super(`Pennylane ${status} : ${String(detail).slice(0, 500)}${droit}`);
    this.status = status;
  }
}

async function api(entiteId, method, chemin, { json, form, query } = {}) {
  const t = token(entiteId);
  if (!t) throw new Error('Pas de token Pennylane pour cette société.');
  const url = BASE + chemin + (query ? '?' + new URLSearchParams(query) : '');
  for (let essai = 0; ; essai++) {
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${t}`, Accept: 'application/json', ...(json ? { 'Content-Type': 'application/json' } : {}) },
      body: json ? JSON.stringify(json) : form,
    });
    // Trop de requêtes, ou fichier pas encore prêt : on réessaie un peu plus tard.
    if ((res.status === 429 || res.status === 409 || res.status === 503) && essai < 6) {
      await attendre(Number(res.headers.get('retry-after')) * 1000 || 2000 * (essai + 1));
      continue;
    }
    const texte = await res.text();
    let corps = null;
    try { corps = texte ? JSON.parse(texte) : null; } catch (_) { corps = texte; }
    if (!res.ok) throw new ErreurPennylane(res.status, corps);
    return corps;
  }
}

async function tout(entiteId, chemin, filtre) {
  const items = [];
  let cursor = null;
  do {
    const query = { limit: '100' };
    if (cursor) query.cursor = cursor;
    if (filtre) query.filter = JSON.stringify(filtre);
    const d = await api(entiteId, 'GET', chemin, { query });
    items.push(...(d.items || []));
    cursor = d.has_more ? d.next_cursor : null;
  } while (cursor);
  return items;
}

async function envoyerFichier(entiteId, buffer, nom, type) {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type }), nom);
  form.append('filename', nom.slice(0, 255));
  const r = await api(entiteId, 'POST', '/file_attachments', { form });
  return r.id;
}

// ---------- clients et fournisseurs (mémorisés une fois trouvés ou créés) ----------
async function memo(entiteId, sens, cle) {
  const { rows } = await pool.query('SELECT pennylane_id FROM pennylane_tiers WHERE entite_id=$1 AND sens=$2 AND cle=$3', [entiteId, sens, cle]);
  return rows[0] ? rows[0].pennylane_id : null;
}
async function retenir(entiteId, sens, cle, id) {
  await pool.query(`INSERT INTO pennylane_tiers (entite_id, sens, cle, pennylane_id) VALUES ($1,$2,$3,$4)
    ON CONFLICT (entite_id, sens, cle) DO UPDATE SET pennylane_id=EXCLUDED.pennylane_id`, [entiteId, sens, cle, id]);
  return id;
}

function adressePostale(texte) {
  const lignes = String(texte || '').split('\n').map((l) => l.trim()).filter(Boolean);
  let i = lignes.findIndex((l) => /\b\d{5}\b/.test(l));
  if (i < 0) i = lignes.length - 1;
  const cp = (lignes[i] || '').match(/\b(\d{5})\b\s*(.*)/);
  return {
    address: lignes.slice(0, Math.max(i, 1)).join(', ').slice(0, 255) || '-',
    postal_code: cp ? cp[1] : '00000',
    city: cp ? (cp[2] || '-').trim() : (lignes[i] || '-'),
    country_alpha2: 'FR',
  };
}

async function client(entiteId, f) {
  const cle = norm(f.client_nom);
  const deja = await memo(entiteId, 'client', cle);
  if (deja) return deja;
  const tva = (f.client_tva || '').replace(/\s/g, '').toUpperCase();
  const liste = await tout(entiteId, '/customers');
  const trouve = liste.find((c) => tva && (c.vat_number || '').replace(/\s/g, '').toUpperCase() === tva)
    || liste.find((c) => norm(c.name) === cle);
  if (trouve) return retenir(entiteId, 'client', cle, trouve.id);
  const cree = await api(entiteId, 'POST', '/company_customers', { json: {
    name: f.client_nom, vat_number: tva || undefined, reg_no: tva.startsWith('FR') ? tva.slice(4) : undefined,
    billing_address: adressePostale(f.client_adresse), external_reference: `compta-client-${entiteId}-${cle}`.slice(0, 255) } });
  return retenir(entiteId, 'client', cle, cree.id);
}

// Variantes d'un nom : complet, sans la partie entre parenthèses, la partie entre parenthèses, avant « - » ou « , ».
function variantes(nom) {
  const n = String(nom || '');
  const v = [n, n.replace(/\(.*?\)/g, ''), ...(n.match(/\(([^)]*)\)/g) || []).map((x) => x.slice(1, -1)), n.split(/\s[-–]\s|,/)[0]];
  return [...new Set(v.map(norm).filter((x) => x.length >= 3))];
}
function trouverFournisseur(nom, liste) {
  const mes = variantes(nom);
  const leurs = liste.map((s) => ({ s, v: variantes(s.name) }));
  return (leurs.find(({ v }) => v.some((x) => mes.includes(x)))
    || leurs.find(({ v }) => v.some((x) => x.length >= 5 && mes.some((y) => y.length >= 5 && (y.startsWith(x) || x.startsWith(y))))) || {}).s;
}

async function fournisseur(entiteId, nom, listeCache) {
  const cle = norm(nom);
  if (!cle) throw new Error('Fournisseur inconnu.');
  const deja = await memo(entiteId, 'fournisseur', cle);
  if (deja) return deja;
  const liste = listeCache || await tout(entiteId, '/suppliers');
  const trouve = trouverFournisseur(nom, liste);
  if (trouve) return retenir(entiteId, 'fournisseur', cle, trouve.id);
  const cree = await api(entiteId, 'POST', '/suppliers', { json: { name: String(nom).slice(0, 255) } });
  if (listeCache) listeCache.push(cree);
  return retenir(entiteId, 'fournisseur', cle, cree.id);
}

// ---------- TVA ----------
const TAUX = [[20, 'FR_200'], [10, 'FR_100'], [5.5, 'FR_55'], [2.1, 'FR_21'], [8.5, 'FR_85']];
function codeTva(taux) {
  if (!Number(taux)) return 'exempt';
  const t = TAUX.find(([v]) => Math.abs(v - Number(taux)) < 0.05);
  return t ? t[1] : 'mixed';
}
function codeTvaDepuisMontants(ht, tva) {
  if (!Number(tva)) return 'exempt';
  if (!Number(ht)) return 'mixed';
  const taux = tva / ht * 100;
  const t = TAUX.find(([v]) => Math.abs(v - taux) <= Math.max(0.15, 1.5 / ht));
  return t ? t[1] : 'mixed';
}

// ---------- journal des envois ----------
async function noter(type, objetId, entiteId, statut, pennylaneId, erreur) {
  await pool.query(`INSERT INTO pennylane_envois (type, objet_id, entite_id, statut, pennylane_id, erreur, envoye_le)
    VALUES ($1,$2,$3,$4,$5,$6,NOW())
    ON CONFLICT (type, objet_id) DO UPDATE SET statut=EXCLUDED.statut, pennylane_id=EXCLUDED.pennylane_id, erreur=EXCLUDED.erreur, envoye_le=NOW()`,
  [type, objetId, entiteId, statut, pennylaneId || null, erreur || null]);
}
async function dejaEnvoye(type, objetId) {
  const { rows } = await pool.query("SELECT 1 FROM pennylane_envois WHERE type=$1 AND objet_id=$2 AND statut IN ('envoye','deja')", [type, objetId]);
  return !!rows[0];
}

// ---------- factures de vente ----------
function mentionsLegales(f) {
  const pen = String(f.facture_penalites || '');
  const phrases = pen.split(/(?<=\.)\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  const cherche = (re) => phrases.filter((s) => re.test(s)).join(' ');
  return {
    late_payment_penalties: (phrases.filter((x) => /retard/i.test(x) && !/forfaitaire|recouvrement/i.test(x)).join(' ') || 'En cas de retard de paiement, des pénalités égales à trois fois le taux d\'intérêt légal seront appliquées.').slice(0, 1024),
    fixed_recovery_cost: (cherche(/forfaitaire|recouvrement|40/i) || 'Indemnité forfaitaire pour frais de recouvrement : 40 €.').slice(0, 1024),
    discount_terms: (cherche(/escompte/i) || 'Pas d\'escompte pour paiement anticipé.').slice(0, 1024),
  };
}

function siren(f) {
  const x = String(f.facture_pied || '').match(/(\d{3}\s?\d{3}\s?\d{3})\s*R\.?C\.?S/i)
    || String(f.facture_tva_intra || '').replace(/\s/g, '').match(/^FR\d{2}(\d{9})$/);
  return x ? x[1].replace(/\s/g, '') : null;
}

function corpsVente(f, fichierId, clientId) {
  const taux = Number(f.taux_tva) || 0;
  const code = codeTva(taux);
  const lignes = (f.lignes || []).map((l) => {
    const ht = r2(l.montant);
    return { label: (l.designation || 'Prestation').slice(0, 255), quantity: 1, unit: 'forfait', raw_currency_unit_price: m(ht),
      currency_amount: ht, currency_tax: r2(ht * taux / 100), vat_rate: code, substance: 'services' };
  });
  // La TVA des lignes doit tomber exactement sur celle de la facture (calculée sur le total HT).
  const tvaFacture = r2(f.totaux.tva);
  const ecart = r2(tvaFacture - lignes.reduce((s, l) => s + l.currency_tax, 0));
  if (lignes.length && ecart) lignes[lignes.length - 1].currency_tax = r2(lignes[lignes.length - 1].currency_tax + ecart);
  for (const l of f.frais || []) {
    lignes.push({ label: (l.designation || 'Frais').slice(0, 255), quantity: 1, unit: 'forfait', raw_currency_unit_price: m(l.montant),
      currency_amount: r2(l.montant), currency_tax: 0, vat_rate: 'exempt', substance: 'services' });
  }
  for (const l of lignes) { l.currency_amount = m(r2(l.currency_amount) + r2(l.currency_tax)); l.currency_tax = m(l.currency_tax); }
  const ht = r2(f.totaux.ht + f.totaux.frais);
  const corps = {
    file_attachment_id: fichierId,
    customer_id: clientId,
    date: jour(f.date),
    deadline: plusJours(f.date, 30),
    invoice_number: f.numero,
    currency: 'EUR',
    currency_amount_before_tax: m(ht),
    currency_tax: m(tvaFacture),
    currency_amount: m(ht + tvaFacture),
    invoice_lines: lignes,
    sale_type: 'services',
    label: `${f.numero} — ${f.client_nom}`.slice(0, 255),
    external_reference: `compta-fv-${f.id}`,
    convert_to_e_invoice: true,
    legal_notices: mentionsLegales(f),
  };
  const s = siren(f);
  if (s) corps.seller_identifiers = [{ type: '0002', value: s }];
  if (!/^[A-Za-z0-9\-+_/]{1,35}$/.test(f.numero || '')) delete corps.convert_to_e_invoice, delete corps.legal_notices, delete corps.seller_identifiers;
  return corps;
}

// deps.factureVente(id) → facture avec totaux ; deps.pdfFacture(f) → Buffer PDF
async function envoyerVente(id, deps, { forcer = false } = {}) {
  const f = await deps.factureVente(id);
  if (!f) throw new Error('Facture introuvable.');
  if (f.statut === 'brouillon' || !f.numero) throw new Error('La facture doit être émise avant l\'envoi.');
  if (f.statut === 'annulee') throw new Error('Facture annulée : elle n\'est pas envoyée.');
  if (!token(f.entite_id)) throw new Error(`Pas de token Pennylane pour ${f.entite}.`);
  if (!forcer && await dejaEnvoye('vente', f.id)) return { deja: true };
  try {
    // Déjà présente dans Pennylane (envoi précédent dont la réponse s'est perdue) ?
    // forcer : la facture remplace une version saisie à la main par le cabinet (qui supprimera l'ancienne).
    const ex = forcer ? [] : await tout(f.entite_id, '/customer_invoices', [{ field: 'invoice_number', operator: 'eq', value: f.numero }]).catch(() => []);
    if (ex[0]) { await noter('vente', f.id, f.entite_id, 'deja', ex[0].id); return { deja: true, id: ex[0].id }; }
    const clientId = await client(f.entite_id, f);
    const pdf = await deps.pdfFacture(f);
    const fichierId = await envoyerFichier(f.entite_id, pdf, `Facture ${f.numero}.pdf`, 'application/pdf');
    const r = await api(f.entite_id, 'POST', '/customer_invoices/import', { json: corpsVente(f, fichierId, clientId) });
    await noter('vente', f.id, f.entite_id, 'envoye', r.id);
    return { id: r.id };
  } catch (e) {
    await noter('vente', f.id, f.entite_id, 'erreur', null, e.message);
    throw e;
  }
}

// ---------- factures d'achat ----------
const TYPES_OK = /^(application\/pdf|image\/(png|jpeg|tiff|bmp|gif))$/;

async function achatsCandidats(entiteId) {
  const { rows } = await pool.query(`
    SELECT o.id, o.entite_id, o.date_op, o.libelle, o.tiers, o.montant_ttc, o.tva, o.numero_facture, o.justif_type, o.justif_nom,
      fo.nom AS fournisseur, pe.statut AS pl_statut, pe.erreur AS pl_erreur, pe.pennylane_id
    FROM operations o JOIN entites e ON e.id = o.entite_id
      LEFT JOIN fournisseurs fo ON fo.id = o.fournisseur_id
      LEFT JOIN pennylane_envois pe ON pe.type = 'achat' AND pe.objet_id = o.id
    WHERE o.entite_id = $1 AND o.type = 'depense' AND o.justif_data IS NOT NULL AND NOT COALESCE(o.perso, FALSE)
      AND o.date_op >= COALESCE(e.debut_analyse, '2000-01-01')
    ORDER BY o.date_op, o.id`, [entiteId]);
  return rows;
}

// Facture déjà dans Pennylane : même montant TTC à quelques jours près, ou même numéro de facture.
function correspondance(op, existantes) {
  const num = String(op.numero_facture || '').trim().toUpperCase();
  const d = new Date(jour(op.date_op)).getTime();
  return existantes.find((s) => num && String(s.invoice_number || '').trim().toUpperCase() === num
      && Math.abs(Number(s.currency_amount ?? s.amount) - Number(op.montant_ttc)) < 1)
    || existantes.find((s) => Math.abs(Math.abs(Number(s.amount ?? s.currency_amount)) - Math.abs(Number(op.montant_ttc))) < 0.015
      && Math.abs(new Date(s.date).getTime() - d) <= 8 * 86400000);
}

async function facturesAchatExistantes(entiteId, depuis) {
  return tout(entiteId, '/supplier_invoices', [{ field: 'date', operator: 'gteq', value: plusJours(depuis, -15) }]);
}

async function envoyerAchat(op, ctx) {
  const entiteId = op.entite_id;
  if (await dejaEnvoye('achat', op.id)) return 'deja';
  const ex = correspondance(op, ctx.existantes);
  if (ex) { await noter('achat', op.id, entiteId, 'deja', ex.id); return 'deja'; }
  if (!TYPES_OK.test(op.justif_type || '')) { await noter('achat', op.id, entiteId, 'erreur', null, `Format de justificatif non accepté par Pennylane (${op.justif_type}).`); return 'erreur'; }
  try {
    const { rows } = await pool.query('SELECT justif_data FROM operations WHERE id=$1', [op.id]);
    const nomF = op.fournisseur || op.tiers || op.libelle;
    const fournisseurId = await fournisseur(entiteId, nomF, ctx.fournisseurs);
    const ext = op.justif_type === 'application/pdf' ? 'pdf' : op.justif_type.split('/')[1].replace('jpeg', 'jpg');
    const nom = `${jour(op.date_op)} ${nomF}`.replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 200) + '.' + ext;
    const fichierId = await envoyerFichier(entiteId, rows[0].justif_data, nom, op.justif_type);
    const ttc = r2(op.montant_ttc), tva = r2(op.tva || 0), ht = r2(ttc - tva);
    const corps = {
      file_attachment_id: fichierId,
      supplier_id: fournisseurId,
      date: jour(op.date_op),
      deadline: jour(op.date_op),
      currency: 'EUR',
      currency_amount_before_tax: m(ht),
      currency_tax: m(tva),
      currency_amount: m(ttc),
      invoice_lines: [{ currency_amount: m(ttc), currency_tax: m(tva), vat_rate: codeTvaDepuisMontants(ht, tva) }],
      label: String(op.libelle || nomF).slice(0, 2000),
      external_reference: `compta-op-${op.id}`,
    };
    if (op.numero_facture) corps.invoice_number = String(op.numero_facture).slice(0, 255);
    const r = await api(entiteId, 'POST', '/supplier_invoices/import', { json: corps });
    await noter('achat', op.id, entiteId, 'envoye', r.id);
    ctx.existantes.push({ id: r.id, invoice_number: corps.invoice_number, amount: ttc, currency_amount: ttc, date: corps.date });
    return 'envoye';
  } catch (e) {
    await noter('achat', op.id, entiteId, 'erreur', null, e.message);
    if (e.status === 401 || e.status === 403) throw e;
    return 'erreur';
  }
}

// ---------- envois groupés en tâche de fond (un seul à la fois) ----------
const travail = { enCours: false, message: null, debut: null, fin: null, compte: null };

function lancer(fn, libelle) {
  if (travail.enCours) return false;
  Object.assign(travail, { enCours: true, message: libelle, debut: new Date(), fin: null, compte: { envoye: 0, deja: 0, erreur: 0 } });
  fn(travail.compte).then(() => { travail.message = `${libelle} : terminé.`; })
    .catch((e) => { travail.message = `${libelle} : arrêté — ${e.message}`; })
    .finally(() => { travail.enCours = false; travail.fin = new Date(); });
  return true;
}

function envoyerAchats(entiteId, ids) {
  return lancer(async (compte) => {
    let ops = await achatsCandidats(entiteId);
    if (ids) ops = ops.filter((o) => ids.includes(o.id));
    ops = ops.filter((o) => !['envoye', 'deja'].includes(o.pl_statut));
    if (!ops.length) return;
    const ctx = { existantes: await facturesAchatExistantes(entiteId, ops[0].date_op), fournisseurs: await tout(entiteId, '/suppliers') };
    for (const op of ops) compte[await envoyerAchat(op, ctx)]++;
  }, `Envoi des achats ${CODES[entiteId]}`);
}

function envoyerVentes(ids, deps) {
  return lancer(async (compte) => {
    for (const id of ids) {
      try { const r = await envoyerVente(id, deps); compte[r.deja ? 'deja' : 'envoye']++; } catch (e) { compte.erreur++; if (e.status === 401) throw e; }
    }
  }, 'Envoi des factures de vente');
}

// Vérification sans rien envoyer : combien d'achats sont déjà dans Pennylane.
async function verifierAchats(entiteId) {
  const ops = (await achatsCandidats(entiteId)).filter((o) => !['envoye', 'deja'].includes(o.pl_statut));
  if (!ops.length) return { ops: [], existantes: 0 };
  const existantes = await facturesAchatExistantes(entiteId, ops[0].date_op);
  for (const o of ops) { const c = correspondance(o, existantes); o.dans_pennylane = c ? { id: c.id, numero: c.invoice_number, date: c.date } : null; }
  return { ops, existantes: existantes.length };
}

async function moi(entiteId) { return api(entiteId, 'GET', '/me'); }

module.exports = { token, societesActives, CODES, envoyerVente, envoyerVentes, envoyerAchats, verifierAchats, achatsCandidats, moi,
  etat: () => ({ ...travail }), _test: { trouverFournisseur, variantes, corpsVente, codeTvaDepuisMontants, correspondance, adressePostale, mentionsLegales, norm } };
