// Import des relevés (compte CIC, carte CIC, AMEX) et rapprochement avec les opérations saisies.
const { pool } = require('./db');
const { idFournisseur } = require('./fournisseurs');

const BANQUE_CARTE = { 'CB CIC': 'CIC', AMEX: 'AMEX' };

// Trouve ou crée le compte correspondant au relevé reconnu.
async function trouverCompte(info, entiteId) {
  const banque = info.banque === 'AMEX' ? 'AMEX' : (info.banque || 'AUTRE');
  const nature = info.nature === 'releve_carte' || banque === 'AMEX' ? 'carte' : 'compte';
  const numero = info.numero ? String(info.numero).replace(/\D/g, '').slice(-4) || null : null;
  let r;
  if (numero) {
    r = await pool.query('SELECT * FROM comptes WHERE banque=$1 AND nature=$2 AND numero=$3', [banque, nature, numero]);
  }
  if ((!r || !r.rows[0]) && entiteId) {
    r = await pool.query('SELECT * FROM comptes WHERE banque=$1 AND nature=$2 AND entite_id=$3 AND (numero IS NULL OR $4::text IS NULL) ORDER BY id LIMIT 1',
      [banque, nature, entiteId, numero]);
  }
  if (r && r.rows[0]) {
    const c = r.rows[0];
    if (!c.entite_id && entiteId) await pool.query('UPDATE comptes SET entite_id=$1 WHERE id=$2', [entiteId, c.id]);
    if (!c.numero && numero) await pool.query('UPDATE comptes SET numero=$1 WHERE id=$2', [numero, c.id]);
    return c.id;
  }
  const ins = await pool.query('INSERT INTO comptes (banque, nature, numero, entite_id) VALUES ($1,$2,$3,$4) RETURNING id',
    [banque, nature, numero, entiteId || null]);
  return ins.rows[0].id;
}

// Insère les lignes d'une page en ignorant celles déjà importées par un autre relevé du même compte.
async function insererLignes(releveId, compteId, page, lignes) {
  let doublons = 0;
  for (const l of lignes) {
    const { rows } = await pool.query(
      `SELECT 1 FROM lignes WHERE compte_id=$1 AND releve_id<>$2 AND date_op=$3 AND montant=$4 AND libelle=$5 LIMIT 1`,
      [compteId, releveId, l.date, l.montant, l.libelle]);
    if (rows[0]) { doublons++; continue; }
    const fId = l.total_carte ? null : await idFournisseur(l.fournisseur);
    await pool.query(
      `INSERT INTO lignes (releve_id, compte_id, page, date_op, libelle, montant, categorie, total_carte, fournisseur_id, fournisseur_vu)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [releveId, compteId, page, l.date, l.libelle, l.montant, l.categorie, l.total_carte, fId, !!(fId || l.total_carte)]);
  }
  if (doublons) await pool.query('UPDATE releves SET nb_doublons = nb_doublons + $1 WHERE id=$2', [doublons, releveId]);
}

// Rapprochement automatique. Ne touche jamais à ce qui est déjà rapproché.
// Virements entre sociétés du groupe (Memmi comprise) : suivis dans Intergroup, pas de rapprochement,
// sauf s'ils règlent une facture (libellé « FACT… », « INVOICE », n° de facture) ou si l'utilisateur l'a refusé.
async function marquerIntergroup() {
  const { autreSociete, FACTURE } = require('./intergroup');
  const { rows } = await pool.query(`SELECT l.id, l.libelle, e.nom AS societe FROM lignes l JOIN comptes c ON c.id = l.compte_id
    LEFT JOIN entites e ON e.id = c.entite_id
    WHERE l.operation_id IS NULL AND l.note_frais_id IS NULL AND l.total_carte IS NULL AND NOT l.intergroup AND NOT l.intergroup_refuse`);
  const ids = rows.filter((l) => autreSociete(l.libelle, l.societe) && !FACTURE.test(l.libelle)).map((l) => l.id);
  if (ids.length) await pool.query('UPDATE lignes SET intergroup=TRUE WHERE id = ANY($1)', [ids]);
}

// Remboursement de compte courant saisi à la main en attendant le relevé : dès que le virement apparaît sur un relevé
// de la société (même montant, à 60 jours près, sans opération), la ligne prend le relais (marquée « Remboursement CC »)
// et la saisie manuelle est supprimée.
async function lierMouvementsManuels() {
  const { rows } = await pool.query(`SELECT id, date, creancier, montant FROM mouvements_manuels
    WHERE nature = 'Remboursement du compte courant' AND debiteur = -1`);
  for (const m of rows) {
    const { rows: l } = await pool.query(`SELECT l.id FROM lignes l JOIN comptes c ON c.id = l.compte_id
      WHERE c.entite_id = $1 AND l.montant = -$2::numeric AND l.operation_id IS NULL AND l.tag IS NULL AND NOT l.ignoree
        AND ABS(l.date_op - $3::date) <= 60
      ORDER BY (l.libelle ~* 'NIZARD|C/?C|COMPTE COURANT|RBT') DESC, ABS(l.date_op - $3::date) LIMIT 1`, [m.creancier, m.montant, m.date]);
    if (!l[0]) continue;
    await pool.query("UPDATE lignes SET tag = 'Remboursement CC' WHERE id = $1", [l[0].id]);
    await pool.query('DELETE FROM mouvements_manuels WHERE id = $1', [m.id]);
  }
}

async function rapprocher() {
  let auto = 0;
  await marquerIntergroup();
  await lierMouvementsManuels();
  auto += await parNumeroFacture();

  // 1) Débits globaux de carte sur le relevé de compte ↔ relevé de carte dont le total correspond.
  const { rows: totaux } = await pool.query(`
    SELECT l.id, l.montant, l.date_op, l.total_carte, c.entite_id
    FROM lignes l JOIN comptes c ON c.id = l.compte_id
    WHERE l.total_carte IS NOT NULL AND l.releve_carte_id IS NULL AND NOT l.ignoree AND l.note_frais_id IS NULL AND NOT l.intergroup`);
  for (const t of totaux) {
    const { rows } = await pool.query(`
      SELECT r.id FROM releves r JOIN comptes c ON c.id = r.compte_id
      WHERE c.nature = 'carte' AND c.banque = $1 AND ($2::int IS NULL OR c.entite_id IS NULL OR c.entite_id = $2)
        AND NOT EXISTS (SELECT 1 FROM lignes x WHERE x.releve_carte_id = r.id)
        AND ABS((SELECT COALESCE(SUM(montant),0) FROM lignes WHERE releve_id = r.id) - $3) < 0.02
      ORDER BY ABS(COALESCE(r.periode_fin, $4::date) - $4::date) LIMIT 1`,
    [BANQUE_CARTE[t.total_carte], t.entite_id, t.montant, t.date_op]);
    if (rows[0]) {
      await pool.query('UPDATE lignes SET releve_carte_id=$1 WHERE id=$2', [rows[0].id, t.id]);
      auto++;
    }
  }

  // 0) Rémunération (virement « REMUNERATION ») : fournisseur « Rémunération » (rien à faire) → écriture automatique de salaire.
  await pool.query(`UPDATE lignes SET fournisseur_id = (SELECT id FROM fournisseurs WHERE cle = 'remuneration' LIMIT 1)
    WHERE libelle ~* 'REMUNERATION' AND montant < 0 AND operation_id IS NULL
      AND (fournisseur_id IS NULL OR fournisseur_id IN (SELECT id FROM fournisseurs WHERE cle ~ 'remuneration' AND COALESCE(mode, '') <> 'rien'))
      AND EXISTS (SELECT 1 FROM fournisseurs WHERE cle = 'remuneration')`);

  // 1 ter) Sur le relevé AMEX, « PRÉLÈVEMENT AUTOMATIQUE ENREGISTRÉ - MERCI » est le règlement de la carte par le compte
  // courant (l'autre face du prélèvement AMEX) : ni recette ni dépense, hors rapprochement.
  await pool.query(`UPDATE lignes l SET ignoree = TRUE FROM comptes c WHERE c.id = l.compte_id AND c.banque = 'AMEX'
    AND l.montant > 0 AND l.libelle ~* 'PRELEVEMENT AUTOMATIQUE ENREGISTRE' AND NOT l.ignoree AND l.operation_id IS NULL`);

  // 1 bis) Prélèvement AMEX sur le compte courant ↔ relevé AMEX de la même société arrêté juste avant
  // (le relevé AMEX contient aussi les remboursements et paiements : on rapproche par la date, pas par le montant).
  const { rows: amex } = await pool.query(`
    SELECT l.id, l.date_op, c.entite_id FROM lignes l JOIN comptes c ON c.id = l.compte_id
    WHERE c.nature = 'compte' AND l.libelle ~* 'AMERICAN EXPRESS' AND l.montant < 0
      AND l.releve_carte_id IS NULL AND l.operation_id IS NULL AND NOT l.ignoree AND l.note_frais_id IS NULL
    ORDER BY l.date_op`);
  for (const a of amex) {
    const { rows } = await pool.query(`
      SELECT r.id FROM releves r JOIN comptes c ON c.id = r.compte_id
      WHERE c.banque = 'AMEX' AND c.entite_id = $1 AND r.periode_fin BETWEEN $2::date - 45 AND $2::date
        AND NOT EXISTS (SELECT 1 FROM lignes x WHERE x.releve_carte_id = r.id)
      ORDER BY r.periode_fin DESC LIMIT 1`, [a.entite_id, a.date_op]);
    if (rows[0]) { await pool.query('UPDATE lignes SET releve_carte_id=$1 WHERE id=$2', [rows[0].id, a.id]); auto++; }
  }

  // 2) Lignes de mouvement ↔ opérations saisies (tickets, factures).
  const { rows: lignes } = await pool.query(`
    SELECT l.id, l.montant, l.date_op, l.libelle, c.nature, c.banque, c.entite_id
    FROM lignes l JOIN comptes c ON c.id = l.compte_id
    WHERE l.operation_id IS NULL AND l.total_carte IS NULL AND NOT l.ignoree AND l.note_frais_id IS NULL AND NOT l.intergroup
    ORDER BY l.date_op`);
  for (const l of lignes) {
    const cands = await candidats(l, 10);
    if (!cands.length) continue;
    // Rapprochement automatique seulement s'il n'y a pas d'ambiguïté.
    if (cands.length === 1 || cands[0].ecart < cands[1].ecart) {
      try {
        await pool.query('UPDATE lignes SET operation_id=$1 WHERE id=$2 AND operation_id IS NULL', [cands[0].id, l.id]);
        auto++;
      } catch (e) { /* opération déjà prise entre-temps */ }
    }
  }
  auto += await ecrituresSansFacture();
  auto += await encaissementsAuto();
  await attribuerSocietes();
  // Opération rapprochée d'une ligne du relevé : payée (ou encaissée) à la date de la ligne.
  await pool.query(`UPDATE operations o SET reglement = 'Réglé', date_paiement = COALESCE(o.date_paiement, l.date_op), updated_at = NOW()
    FROM lignes l WHERE l.operation_id = o.id AND (o.reglement IS NULL OR o.reglement = 'Non réglé')
      AND ABS(ABS(l.montant) - COALESCE(o.montant_debite, o.montant_ttc)) < 0.01`);
  await majDevises();
  return auto;
}

// Virement dont le libellé cite le n° d'une facture saisie (même montant, à un an près) : c'est elle qu'il règle,
// quel que soit le moyen de paiement noté. Corrige aussi un rapprochement fait avec une autre facture du même montant.
async function parNumeroFacture() {
  const N = (x) => `regexp_replace(upper(${x}), '[^A-Z0-9]', '', 'g')`;
  const { rows } = await pool.query(`
    SELECT DISTINCT ON (l.id) l.id AS ligne, o.id AS op, l.operation_id AS avant
    FROM lignes l JOIN operations o ON length(${N('o.numero_facture')}) >= 5
      AND position(${N('o.numero_facture')} IN ${N('l.libelle')}) > 0
      AND ABS(COALESCE(o.montant_debite, o.montant_ttc) - ABS(l.montant)) < 0.01
      AND o.type = CASE WHEN l.montant < 0 THEN 'depense' ELSE 'recette' END
      AND ABS(o.date_op - l.date_op) <= 365
    LEFT JOIN operations a ON a.id = l.operation_id
    WHERE l.total_carte IS NULL AND NOT l.ignoree AND l.note_frais_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM lignes x WHERE x.operation_id = o.id)
      AND (l.operation_id IS NULL OR (length(COALESCE(a.numero_facture, '')) >= 0
        AND position(${N("COALESCE(NULLIF(a.numero_facture, ''), '§')")} IN ${N('l.libelle')}) = 0
        AND a.justif_data IS NOT NULL))
    ORDER BY l.id, ABS(o.date_op - l.date_op)`);
  for (const r of rows) {
    try {
      await pool.query('UPDATE lignes SET operation_id=$1 WHERE id=$2', [r.op, r.ligne]);
      await corrigerDepuisLigne(r.ligne);
      if (r.avant) {
        await pool.query(`UPDATE operations SET reglement = CASE WHEN reglement_saisi THEN reglement ELSE NULL END, date_paiement = NULL,
          updated_at = NOW() WHERE id=$1`, [r.avant]);
        console.log(`Ligne ${r.ligne} : rapprochée de la facture ${r.op} (n° dans le libellé) au lieu de ${r.avant}`);
      }
    } catch (e) { /* opération déjà prise */ }
  }
  return rows.length;
}

// Encaissements automatiques (virements Stripe…) : chaque crédit du relevé devient une recette « Ventes / honoraires ».
// Réglage provisoire « revenus_auto » : tant qu'on ne facture pas depuis le logiciel, tout virement reçu sur un compte
// courant devient une recette de sa société, sans rapprochement — sauf remboursements, annulations, rachats d'assurance vie
// et crédits venant d'un fournisseur (remboursement d'achat).
async function encaissementsAuto() {
  // D'abord : un virement reçu qui correspond à une facture de vente saisie (même société, même montant, facture émise
  // dans les 6 mois avant, pas encore rapprochée) la règle — pas de recette en double.
  await pool.query(`
    UPDATE lignes l SET operation_id = m.op FROM (
      SELECT DISTINCT ON (l.id) l.id AS ligne, o.id AS op
      FROM lignes l JOIN comptes c ON c.id = l.compte_id
      JOIN operations o ON o.entite_id = c.entite_id AND o.type = 'recette' AND COALESCE(o.notes, '') NOT LIKE 'Encaissement automatique%'
        AND ABS(o.montant_ttc - l.montant) < 0.01 AND o.date_op BETWEEN l.date_op - 180 AND l.date_op + 5
        AND NOT EXISTS (SELECT 1 FROM lignes x WHERE x.operation_id = o.id)
      WHERE l.montant > 0 AND l.operation_id IS NULL AND NOT l.ignoree AND NOT l.intergroup AND l.note_frais_id IS NULL
      ORDER BY l.id, (o.numero_facture IS NOT NULL AND position(upper(o.numero_facture) IN upper(l.libelle)) > 0) DESC, l.date_op - o.date_op
    ) m WHERE l.id = m.ligne AND l.operation_id IS NULL AND NOT EXISTS (SELECT 1 FROM lignes x WHERE x.operation_id = m.op)`);
  // Facture de vente saisie après coup : elle remplace la recette automatique créée pour son virement.
  const { rows: rempl } = await pool.query(`
    SELECT DISTINCT ON (a.id) l.id AS ligne, a.id AS auto, o.id AS op
    FROM lignes l JOIN operations a ON a.id = l.operation_id AND a.notes LIKE 'Encaissement automatique%' AND a.justif_data IS NULL
    JOIN comptes c ON c.id = l.compte_id
    JOIN operations o ON o.entite_id = c.entite_id AND o.type = 'recette' AND COALESCE(o.notes, '') NOT LIKE 'Encaissement automatique%'
      AND ABS(o.montant_ttc - l.montant) < 0.01 AND o.date_op BETWEEN l.date_op - 180 AND l.date_op + 5
      AND NOT EXISTS (SELECT 1 FROM lignes x WHERE x.operation_id = o.id)
    ORDER BY a.id, l.date_op - o.date_op`);
  for (const r of rempl) {
    await pool.query('UPDATE lignes SET operation_id=$1 WHERE id=$2', [r.op, r.ligne]);
    await pool.query("DELETE FROM operations WHERE id=$1 AND notes LIKE 'Encaissement automatique%'", [r.auto]);
    await pool.query("UPDATE operations o SET reglement='Réglé', date_paiement=COALESCE(o.date_paiement, l.date_op) FROM lignes l WHERE l.id=$1 AND o.id=$2", [r.ligne, r.op]);
  }
  const { rows: cfg } = await pool.query("SELECT 1 FROM app_config WHERE cle='revenus_auto' AND valeur='1'");
  const tous = !!cfg[0];
  const { rows } = await pool.query(`
    SELECT l.id, l.date_op, l.libelle, l.montant, c.entite_id, c.nature, c.banque, e.nom AS entite, f.id AS fid,
      COALESCE(f.nom, CASE WHEN l.libelle ~* 'stripe' THEN 'Stripe' ELSE initcap(left(regexp_replace(l.libelle, '^(VIR(EMENT)?( INST)?|REM CHQ) ', '', 'i'), 40)) END) AS fnom
    FROM lignes l JOIN comptes c ON c.id = l.compte_id JOIN entites e ON e.id = c.entite_id LEFT JOIN fournisseurs f ON f.id = l.fournisseur_id
    WHERE l.montant > 0 AND l.operation_id IS NULL AND l.total_carte IS NULL AND NOT l.ignoree AND l.note_frais_id IS NULL AND NOT l.intergroup
      AND NOT hors_exercice(l.compte_id, l.date_op)
      AND (f.encaissement_auto OR (f.id IS NULL AND l.libelle ~* 'stripe')
        OR ($1 AND c.nature = 'compte' AND l.libelle !~* '(RMBT|REMB|ANNUL|AVOIR|ASSURANCE VIE|RETOUR|REJET)'
          AND NOT EXISTS (SELECT 1 FROM operations x WHERE x.fournisseur_id = l.fournisseur_id AND x.type = 'depense')))`, [tous]);
  const { rows: cat } = await pool.query("SELECT id FROM categories WHERE nom = 'Ventes / honoraires'");
  const { rows: loyer } = await pool.query("SELECT id FROM categories WHERE nom = 'Loyers perçus'");
  for (const l of rows) {
    if (l.entite === 'SCI E NIZARD' && loyer[0]) l.cat = loyer[0].id;
    const { rows: ins } = await pool.query(
      `INSERT INTO operations (entite_id, date_op, type, categorie_id, libelle, tiers, montant_ttc, tva, notes, paiement,
         reglement, date_paiement, fournisseur_id)
       VALUES ($1,$2,'recette',$3,$4,$5,$6,0,'Encaissement automatique (virement reçu)',$7,'Réglé',$2,$8) RETURNING id`,
      [l.entite_id, l.date_op, l.cat || (cat[0] ? cat[0].id : null), l.libelle, l.fnom, Number(l.montant), paiementAttendu(l), l.fid]);
    await pool.query('UPDATE lignes SET operation_id=$1 WHERE id=$2 AND operation_id IS NULL', [ins[0].id, l.id]);
  }
  return rows.length;
}

// Organismes sans facture (URSSAF, DGFIP…) : chaque ligne de relevé devient une écriture réglée, sans justificatif demandé.
async function ecrituresSansFacture() {
  const { rows } = await pool.query(`
    SELECT l.id, l.date_op, l.libelle, l.montant, c.entite_id, c.nature, c.banque, f.id AS fid, f.nom AS fnom, f.cle, (f.mode = 'rien' OR f.ecriture_auto) AS rien
    FROM lignes l JOIN comptes c ON c.id = l.compte_id JOIN fournisseurs f ON f.id = l.fournisseur_id
    WHERE (f.mode = 'rien' OR f.ecriture_auto OR f.recup_annuelle) AND l.operation_id IS NULL AND l.total_carte IS NULL AND NOT l.ignoree AND l.note_frais_id IS NULL AND NOT l.intergroup AND c.entite_id IS NOT NULL
      AND NOT hors_exercice(l.compte_id, l.date_op)`);
  let n = 0;
  for (const l of rows) {
    // Rien à faire (URSSAF, impôts, salaires…) : catégorie habituelle du fournisseur, sinon celle de l'organisme.
    // Session annuelle : catégorie habituelle du fournisseur.
    const { rows: cat } = await pool.query(`SELECT COALESCE(
        (SELECT categorie_id FROM operations WHERE fournisseur_id=$1 AND categorie_id IS NOT NULL ORDER BY date_op DESC LIMIT 1),
        CASE WHEN $2 THEN (SELECT id FROM categories WHERE nom = CASE WHEN $3 ~ 'urssaf' THEN 'Salaires & charges sociales'
          WHEN $3 ~ '(^| )(urssaf|dgfip|sie|impots|tresor public)( |$)' THEN 'Impôts & taxes' ELSE 'Salaires & charges sociales' END) END) AS id`,
      [l.fid, l.rien, l.cle]);
    const { rows: ins } = await pool.query(
      `INSERT INTO operations (entite_id, date_op, type, categorie_id, libelle, tiers, montant_ttc, tva, notes, paiement,
         reglement, date_paiement, fournisseur_id, justif_attendu)
       VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8,$9,'Réglé',$2,$10,$11) RETURNING id`,
      [l.entite_id, l.date_op, Number(l.montant) < 0 ? 'depense' : 'recette', cat[0] ? cat[0].id : null, l.libelle, l.fnom,
        Math.abs(Number(l.montant)),
        l.rien ? 'Écriture automatique — rien à faire'
          : 'Justificatif à télécharger lors de la session annuelle',
        paiementAttendu(l), l.fid, !l.rien]);
    await pool.query('UPDATE lignes SET operation_id=$1 WHERE id=$2 AND operation_id IS NULL', [ins[0].id, l.id]);
    n++;
  }
  return n;
}

// Une opération saisie avec « société à déterminer » prend la société du compte où elle a été rapprochée.
async function attribuerSocietes() {
  await pool.query(`UPDATE operations o SET entite_id = c.entite_id
    FROM lignes l JOIN comptes c ON c.id = l.compte_id
    WHERE l.operation_id = o.id AND o.entite_id IS NULL AND c.entite_id IS NOT NULL`);
  // Idem pour le moyen de paiement : carte CIC, AMEX ou compte courant.
  await pool.query(`UPDATE operations o SET paiement = CASE
      WHEN c.nature = 'carte' AND c.banque = 'AMEX' THEN 'AMEX'
      WHEN c.nature = 'carte' AND c.banque = 'BPOP' THEN 'CB Banque Pop'
      WHEN c.nature = 'carte' THEN 'CB CIC'
      WHEN c.banque = 'BNP' THEN 'Virement BNP'
      WHEN c.banque = 'BPOP' THEN 'Virement Banque Pop'
      ELSE 'Virement / prélèvement CIC' END
    FROM lignes l JOIN comptes c ON c.id = l.compte_id
    WHERE l.operation_id = o.id AND o.paiement IS NULL`);
  // Apprentissage des cartes : une opération payée avec « •••• 1001 » rapprochée sur le relevé AMEX → 1001 = AMEX.
  await pool.query(`INSERT INTO cartes (numero, paiement)
    SELECT DISTINCT ON (substring(o.carte from '(\\d{4})\\D*$')) substring(o.carte from '(\\d{4})\\D*$'),
      CASE WHEN c.banque = 'AMEX' THEN 'AMEX' ELSE 'CB CIC' END
    FROM operations o JOIN lignes l ON l.operation_id = o.id JOIN comptes c ON c.id = l.compte_id
    WHERE c.nature = 'carte' AND o.carte ~ '\\d{4}\\D*$'
    ON CONFLICT (numero) DO NOTHING`);
  await appliquerCartes();
}

// Moyen de paiement déduit des cartes connues, pour les opérations où il manque.
async function appliquerCartes() {
  await pool.query(`UPDATE operations o SET paiement = k.paiement FROM cartes k
    WHERE o.paiement IS NULL AND o.carte IS NOT NULL AND substring(o.carte from '(\\d{4})\\D*$') = k.numero`);
}

// Moyen de paiement d'un document : mention explicite, marque de la carte, ou carte déjà connue.
// Moyen de paiement proposé seulement quand il est sûr : carte déjà connue (4 derniers chiffres), AMEX écrit
// sur le document, ou mention manuscrite. Sinon rien (« Je ne sais plus », déterminé au rapprochement).
// Société d'après la carte utilisée (4 derniers chiffres d'une carte connue rattachée à une société).
async function societeDepuisCarte(r) {
  const m = r.carte && String(r.carte).match(/(\d{4})\D*$/);
  if (!m) return null;
  const { rows } = await pool.query('SELECT entite FROM cartes WHERE numero=$1', [m[1]]);
  return (rows[0] && rows[0].entite) || null;
}

async function paiementDepuisDocument(r) {
  if (r.paiement && (['Avance CC', 'Note de frais'].includes(r.paiement) || r.mentions_manuscrites)) return r.paiement;
  if (r.carte && /amex|american\s*express/i.test(r.carte)) return 'AMEX';
  const m = r.carte && String(r.carte).match(/(\d{4})\D*$/);
  if (m) {
    const { rows } = await pool.query('SELECT paiement FROM cartes WHERE numero=$1', [m[1]]);
    if (rows[0]) return rows[0].paiement;
  }
  return null;
}

// Moyen de paiement attendu pour une ligne d'un compte donné.
function paiementAttendu(c) {
  const cb = c.banque === 'BPOP' ? 'CB Banque Pop' : 'CB CIC';
  if (c.nature === 'carte') return c.banque === 'AMEX' ? 'AMEX' : cb;
  // Carte à débit immédiat : le paiement apparaît directement sur le compte (« PAIEMENT CB … »).
  if (/^PAIEMENT CB\b/i.test(c.libelle || '')) return cb;
  return c.banque === 'BNP' ? 'Virement BNP' : c.banque === 'BPOP' ? 'Virement Banque Pop' : 'Virement / prélèvement CIC';
}
const VIREMENTS = ['Virement / prélèvement CIC', 'Virement Banque Pop', 'Virement BNP'];

// Écarts entre ce qui a été saisi sur l'opération et ce que dit le relevé.
function ecarts(op, compte, nomsEntites) {
  const e = [];
  if (op.entite_id && compte.entite_id && op.entite_id !== compte.entite_id) {
    e.push(`société saisie « ${nomsEntites[op.entite_id] || '?'} », le relevé indique « ${nomsEntites[compte.entite_id] || '?'} »`);
  }
  const attendu = paiementAttendu({ ...compte, libelle: op.ligne_libelle || compte.libelle });
  // Sur un compte courant, un virement de la même banque (ou « Autre ») n'est pas un écart, même pour un « PAIEMENT CB ».
  const okCompte = compte.nature === 'compte' && (op.paiement === 'Autre' || (VIREMENTS.includes(op.paiement) && op.paiement === paiementAttendu({ ...compte, libelle: '' })));
  if (op.paiement && op.paiement !== attendu && !okCompte) {
    e.push(`paiement saisi « ${op.paiement} », le relevé indique « ${attendu} »`);
  }
  return e;
}

// Opérations pouvant correspondre à une ligne (même montant, dates proches, pas encore rapprochées).
// strict : même société et moyen de paiement compatible. Sinon : toutes (pour détecter les erreurs de saisie).
async function candidats(l, jours, strict = true) {
  const type = Number(l.montant) < 0 ? 'depense' : 'recette';
  let filtre = '';
  if (strict) {
    filtre = 'AND ($5::int IS NULL OR o.entite_id IS NULL OR o.entite_id = $5) ';
    if (l.nature === 'carte') {
      filtre += l.banque === 'AMEX' ? "AND (o.paiement = 'AMEX' OR o.paiement IS NULL)" : "AND (o.paiement = 'CB CIC' OR o.paiement IS NULL)";
    } else {
      // Sur le compte courant : pas les achats payés par carte (ils sont dans le relevé de carte) ni les avances en compte courant.
      // (sauf carte à débit immédiat : « PAIEMENT CB … » directement sur le compte).
      filtre += /^PAIEMENT CB\b/i.test(l.libelle || '')
        ? "AND (o.paiement IS NULL OR o.paiement NOT IN ('AMEX','Avance CC','Note de frais')) AND o.note_frais_id IS NULL"
        : "AND (o.paiement IS NULL OR o.paiement NOT IN ('CB CIC','CB Banque Pop','AMEX','Avance CC','Note de frais')) AND o.note_frais_id IS NULL";
    }
  }
  const { rows } = await pool.query(`
    SELECT o.id, o.date_op, o.libelle, o.tiers, o.montant_ttc, o.entite_id, o.paiement, e.nom AS entite,
      ABS(o.date_op - $3::date) AS ecart
    FROM operations o LEFT JOIN entites e ON e.id = o.entite_id
    WHERE o.type = $1 AND (ABS(o.montant_ttc - ABS($2::numeric)) < 0.01
      OR ABS(COALESCE(o.montant_debite, -1) - ABS($2::numeric)) < 0.01
      -- Document en devise : montant en euros estimé, le débit réel peut s'en écarter (cours, frais de change).
      OR (o.devise IS NOT NULL AND o.montant_debite IS NULL AND ABS(o.montant_ttc - ABS($2::numeric)) <= 0.05 * ABS($2::numeric)))
      AND ABS(o.date_op - $3::date) <= $4
      AND ($5::int IS NULL OR TRUE)
      AND NOT EXISTS (SELECT 1 FROM lignes x WHERE x.operation_id = o.id)
      ${filtre}
    ORDER BY ecart, o.id`, [type, l.montant, l.date_op, jours, l.entite_id]);
  return rows;
}

// Corrige l'opération rapprochée selon le relevé (société du compte, moyen de paiement).
// Document en devise rapproché : le montant en euros devient celui réellement débité.
async function majDevises() {
  await pool.query(`UPDATE operations o SET montant_ttc = ABS(l.montant), montant_debite = ABS(l.montant), tva = 0, updated_at = NOW()
    FROM lignes l WHERE l.operation_id = o.id AND o.devise IS NOT NULL AND o.montant_debite IS NULL`);
}

async function corrigerDepuisLigne(ligneId) {
  const { rows } = await pool.query(
    `SELECT l.operation_id, l.libelle, c.entite_id, c.nature, c.banque FROM lignes l JOIN comptes c ON c.id = l.compte_id WHERE l.id=$1`, [ligneId]);
  const r = rows[0];
  if (!r || !r.operation_id) return;
  await pool.query('UPDATE operations SET entite_id = COALESCE($1, entite_id), paiement = $2, updated_at = NOW() WHERE id = $3',
    [r.entite_id, paiementAttendu(r), r.operation_id]);
}

// Justificatif déposé pour une opération créée en attente (session annuelle) : on complète cette opération.
// Opération créée d'office depuis le relevé (session annuelle, rien à faire) sans justificatif, correspondant à un document :
// même montant (TTC ou débité), date à 10 jours près. Le fournisseur n'est pas exigé (le document peut le révéler
// différemment de ce qu'on imaginait) ; à égalité, on préfère le même fournisseur.
async function trouverProvisoire(montants, date, fournisseur) {
  const { idFournisseur } = require('./fournisseurs');
  montants = montants.map(Number).filter((m) => m > 0);
  if (!montants.length || !date) return null;
  const fid = fournisseur ? await idFournisseur(fournisseur) : null;
  const { rows } = await pool.query(`
    SELECT o.id FROM operations o
    WHERE o.justif_data IS NULL AND (o.justif_attendu OR o.notes LIKE 'Écriture automatique%')
      AND EXISTS (SELECT 1 FROM unnest($1::numeric[]) m WHERE ABS(o.montant_ttc - m) < 0.01)
      AND ABS(o.date_op - $2::date) <= 10
    ORDER BY (o.fournisseur_id IS NOT DISTINCT FROM $3) DESC, ABS(o.date_op - $2::date) LIMIT 1`, [montants, date, fid]);
  return rows[0] ? rows[0].id : null;
}

// Document déposé (session annuelle ou scan) : complète l'opération provisoire au lieu d'en créer une autre.
async function completerAttendu(r, doc) {
  const id = await trouverProvisoire([r.montant_ttc, r.montant_paye].filter(Boolean), r.date, r.fournisseur);
  if (!id) return null;
  const { rows: cat } = r.categorie ? await pool.query('SELECT id FROM categories WHERE nom=$1', [r.categorie]) : { rows: [] };
  await pool.query(`UPDATE operations SET justif_attendu = FALSE, justif_nom=$1, justif_type=$2, justif_data=$3,
      tva = $4, numero_facture = COALESCE($5, numero_facture), date_op = $6, tiers = COALESCE($7, tiers),
      categorie_id = COALESCE($8, categorie_id), notes = 'Justificatif déposé et rattaché à l''opération du relevé', updated_at = NOW()
    WHERE id = $9`,
    [doc.nom, doc.mimetype, doc.data, r.tva || 0, r.numero_facture || null, r.date, r.fournisseur || null, cat[0] ? cat[0].id : null, id]);
  if (r.fournisseur) await require('./fournisseurs').lierOperation(id, r.fournisseur);
  return id;
}

module.exports = {
  societeDepuisCarte,
  majDevises, completerAttendu, trouverProvisoire, trouverCompte, insererLignes, rapprocher, candidats, attribuerSocietes, ecarts, paiementAttendu, corrigerDepuisLigne, paiementDepuisDocument, appliquerCartes };
