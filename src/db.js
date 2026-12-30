const { Pool } = require('pg');

const connectionString = process.env.DATABASE_URL;
const isLocal = !connectionString || /localhost|127\.0\.0\.1/.test(connectionString);

const pool = new Pool({
  connectionString,
  ssl: isLocal ? false : { rejectUnauthorized: false },
});

const ENTITES = ['SCI E NIZARD', 'BMG', 'LMF', 'Simple and New', 'Memmi'];

async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      nom TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      is_admin BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS entites (
      id SERIAL PRIMARY KEY,
      nom TEXT UNIQUE NOT NULL
    );
    CREATE TABLE IF NOT EXISTS categories (
      id SERIAL PRIMARY KEY,
      nom TEXT UNIQUE NOT NULL
    );
    CREATE TABLE IF NOT EXISTS operations (
      id SERIAL PRIMARY KEY,
      entite_id INTEGER NOT NULL REFERENCES entites(id),
      date_op DATE NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('recette','depense')),
      categorie_id INTEGER REFERENCES categories(id),
      libelle TEXT NOT NULL,
      tiers TEXT,
      montant_ttc NUMERIC(12,2) NOT NULL,
      tva NUMERIC(12,2) NOT NULL DEFAULT 0,
      notes TEXT,
      justif_nom TEXT,
      justif_type TEXT,
      justif_data BYTEA,
      created_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_ops_entite_date ON operations(entite_id, date_op);
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS paiement TEXT;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS carte TEXT;
    CREATE TABLE IF NOT EXISTS lots (
      id SERIAL PRIMARY KEY,
      nom TEXT NOT NULL,
      statut TEXT NOT NULL DEFAULT 'en_cours',
      total_pages INTEGER,
      pages_traitees INTEGER NOT NULL DEFAULT 0,
      erreur TEXT,
      created_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS depots (
      id SERIAL PRIMARY KEY,
      nom TEXT NOT NULL,
      mimetype TEXT NOT NULL,
      data BYTEA NOT NULL,
      resultat JSONB,
      erreur TEXT,
      created_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE depots ADD COLUMN IF NOT EXISTS lot_id INTEGER REFERENCES lots(id) ON DELETE CASCADE;
    ALTER TABLE depots ADD COLUMN IF NOT EXISTS page INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE depots ADD COLUMN IF NOT EXISTS ordre INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE depots ADD COLUMN IF NOT EXISTS statut TEXT NOT NULL DEFAULT 'a_valider';
    ALTER TABLE lots ADD COLUMN IF NOT EXISTS nature TEXT;
    ALTER TABLE lots ADD COLUMN IF NOT EXISTS hash TEXT;
    ALTER TABLE lots ADD COLUMN IF NOT EXISTS data BYTEA;
    ALTER TABLE lots ADD COLUMN IF NOT EXISTS mimetype TEXT;
    ALTER TABLE lots ADD COLUMN IF NOT EXISTS source TEXT;
    ALTER TABLE lots ADD COLUMN IF NOT EXISTS auto BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE lots ADD COLUMN IF NOT EXISTS info TEXT;
    ALTER TABLE depots ADD COLUMN IF NOT EXISTS operation_id INTEGER REFERENCES operations(id) ON DELETE SET NULL;
    CREATE TABLE IF NOT EXISTS emails_recus (
      id SERIAL PRIMARY KEY,
      message_id TEXT UNIQUE NOT NULL,
      de TEXT,
      sujet TEXT,
      recu_le TIMESTAMPTZ,
      statut TEXT NOT NULL,
      nb_pj INTEGER NOT NULL DEFAULT 0,
      lot_ids INTEGER[] NOT NULL DEFAULT '{}',
      info JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_lots_hash ON lots(hash);
    CREATE TABLE IF NOT EXISTS comptes (
      id SERIAL PRIMARY KEY,
      banque TEXT NOT NULL,
      nature TEXT NOT NULL CHECK (nature IN ('compte','carte')),
      numero TEXT,
      entite_id INTEGER REFERENCES entites(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS releves (
      id SERIAL PRIMARY KEY,
      lot_id INTEGER REFERENCES lots(id) ON DELETE SET NULL,
      compte_id INTEGER NOT NULL REFERENCES comptes(id),
      nom TEXT NOT NULL,
      mimetype TEXT NOT NULL,
      data BYTEA NOT NULL,
      periode_debut DATE,
      periode_fin DATE,
      solde_debut NUMERIC(12,2),
      solde_fin NUMERIC(12,2),
      nb_doublons INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS lignes (
      id SERIAL PRIMARY KEY,
      releve_id INTEGER NOT NULL REFERENCES releves(id) ON DELETE CASCADE,
      compte_id INTEGER NOT NULL REFERENCES comptes(id),
      page INTEGER,
      date_op DATE NOT NULL,
      libelle TEXT NOT NULL,
      montant NUMERIC(12,2) NOT NULL,
      categorie TEXT,
      total_carte TEXT,
      operation_id INTEGER REFERENCES operations(id) ON DELETE SET NULL,
      releve_carte_id INTEGER REFERENCES releves(id) ON DELETE SET NULL,
      ignoree BOOLEAN NOT NULL DEFAULT FALSE
    );
    CREATE INDEX IF NOT EXISTS idx_lignes_compte ON lignes(compte_id, date_op);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_lignes_operation ON lignes(operation_id) WHERE operation_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS fournisseurs (
      id SERIAL PRIMARY KEY,
      nom TEXT NOT NULL,
      cle TEXT UNIQUE NOT NULL,
      type TEXT CHECK (type IN ('recurrent','ponctuel')),
      en_ligne BOOLEAN,
      url TEXT,
      recuperation TEXT,
      note TEXT,
      classe_le TIMESTAMPTZ,
      modifie_main BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE lignes ADD COLUMN IF NOT EXISTS fournisseur_id INTEGER REFERENCES fournisseurs(id) ON DELETE SET NULL;
    ALTER TABLE lignes ADD COLUMN IF NOT EXISTS fournisseur_vu BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE operations ALTER COLUMN entite_id DROP NOT NULL;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS livraison TEXT;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS reglement TEXT;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS montant_debite NUMERIC(12,2);
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS numero_facture TEXT;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS date_paiement DATE;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS recu_nom TEXT;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS recu_type TEXT;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS recu_data BYTEA;
    CREATE TABLE IF NOT EXISTS cartes (
      numero TEXT PRIMARY KEY,
      paiement TEXT NOT NULL,
      appris_le TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE cartes ADD COLUMN IF NOT EXISTS entite TEXT; -- société à qui appartient la carte (NULL = carte personnelle ou inconnue)
    ALTER TABLE lignes ADD COLUMN IF NOT EXISTS ecart_accepte BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE fournisseurs ADD COLUMN IF NOT EXISTS automatise BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE fournisseurs ADD COLUMN IF NOT EXISTS ecriture_auto BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE fournisseurs ADD COLUMN IF NOT EXISTS recup_annuelle BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS justif_attendu BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE fournisseurs ADD COLUMN IF NOT EXISTS mode TEXT;
    ALTER TABLE entites ADD COLUMN IF NOT EXISTS debut_exercice INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE entites ADD COLUMN IF NOT EXISTS facture_prefixe TEXT;
    ALTER TABLE entites ADD COLUMN IF NOT EXISTS facture_prochain INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE entites ADD COLUMN IF NOT EXISTS facture_tva_intra TEXT;
    ALTER TABLE entites ADD COLUMN IF NOT EXISTS facture_mention_tva TEXT;
    ALTER TABLE entites ADD COLUMN IF NOT EXISTS facture_banque TEXT;
    ALTER TABLE entites ADD COLUMN IF NOT EXISTS facture_conditions TEXT;
    ALTER TABLE entites ADD COLUMN IF NOT EXISTS facture_penalites TEXT;
    ALTER TABLE entites ADD COLUMN IF NOT EXISTS facture_pied TEXT;
    ALTER TABLE entites ADD COLUMN IF NOT EXISTS facture_adresse TEXT;
    ALTER TABLE entites ADD COLUMN IF NOT EXISTS logo BYTEA;
    ALTER TABLE entites ADD COLUMN IF NOT EXISTS logo_type TEXT;
    CREATE TABLE IF NOT EXISTS factures_vente (
      id SERIAL PRIMARY KEY,
      entite_id INTEGER NOT NULL REFERENCES entites(id),
      numero TEXT,
      date DATE,
      client_nom TEXT,
      client_adresse TEXT,
      client_tva TEXT,
      bon_commande TEXT,
      lignes JSONB NOT NULL DEFAULT '[]',
      frais JSONB NOT NULL DEFAULT '[]',
      taux_tva NUMERIC(5,2) NOT NULL DEFAULT 20,
      acompte NUMERIC(12,2) NOT NULL DEFAULT 0,
      conditions TEXT,
      statut TEXT NOT NULL DEFAULT 'brouillon',
      operation_id INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      emise_le TIMESTAMPTZ,
      UNIQUE (entite_id, numero)
    );
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS facture_vente_id INTEGER;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS justif_orig BYTEA;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS doc_a_societe BOOLEAN;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS doc_a_paiement BOOLEAN;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS invites TEXT;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS objet TEXT;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS doc_a_invites BOOLEAN;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS type_document TEXT;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS reglement_saisi BOOLEAN NOT NULL DEFAULT FALSE;
    CREATE TABLE IF NOT EXISTS notes_frais (
      id SERIAL PRIMARY KEY,
      entite_id INTEGER REFERENCES entites(id) ON DELETE SET NULL,
      beneficiaire TEXT,
      date DATE,
      periode TEXT,
      montant NUMERIC(12,2),
      nom TEXT, mimetype TEXT, data BYTEA,
      lignes JSONB,
      notes TEXT,
      created_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS perso BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE releves ADD COLUMN IF NOT EXISTS ecart_soldes NUMERIC(12,2);
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS note_tampon TEXT;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS traduction TEXT;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS attente_complement TEXT; -- rapprochée, mais un complément de paiement est attendu (texte : lequel)
    -- Investissement (immobilisation) : amorti sur sa durée au lieu d'être une charge de l'exercice.
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS investissement BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS amort_annees NUMERIC(5,2);   -- durée d'amortissement en années
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS amort_debut DATE;            -- mise en service (date de l'achat par défaut)
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS invest_a_confirmer BOOLEAN NOT NULL DEFAULT FALSE; -- proposé automatiquement
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS devise TEXT;                -- document en devise étrangère (ILS, USD…) ; NULL = euros
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS montant_devise NUMERIC(12,2); -- total du document dans sa devise       -- ticket en langue étrangère : traduction française ('' = déjà en français)
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS justif_orig_type TEXT; -- type du fichier d'origine quand le justificatif a été converti en PDF
    ALTER TABLE lignes ADD COLUMN IF NOT EXISTS hors_destination TEXT;
    ALTER TABLE lignes ADD COLUMN IF NOT EXISTS tag TEXT;
    ALTER TABLE lignes ADD COLUMN IF NOT EXISTS intergroup_entite_id INTEGER; -- autre société d'un virement intergroup indiqué à la main -- étiquette de suivi (ex. « Email à Léon »)
    ALTER TABLE lignes ADD COLUMN IF NOT EXISTS intergroup BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE lignes ADD COLUMN IF NOT EXISTS intergroup_refuse BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS compense_avec INTEGER REFERENCES operations(id) ON DELETE SET NULL;
    ALTER TABLE lignes ADD COLUMN IF NOT EXISTS signe_corrige BOOLEAN NOT NULL DEFAULT FALSE;
    CREATE TABLE IF NOT EXISTS destinations_hors (
      id SERIAL PRIMARY KEY, nom TEXT NOT NULL, email TEXT NOT NULL, ordre INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS envois_hors (
      id SERIAL PRIMARY KEY, destination TEXT, email TEXT, fichier TEXT, fournisseur TEXT, date_doc DATE, montant NUMERIC(12,2),
      depot_id INTEGER, operation_id INTEGER, envoye_par INTEGER, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE lignes ADD COLUMN IF NOT EXISTS note_frais_id INTEGER REFERENCES notes_frais(id) ON DELETE SET NULL;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS note_frais_id INTEGER REFERENCES notes_frais(id) ON DELETE SET NULL;
    ALTER TABLE fournisseurs ADD COLUMN IF NOT EXISTS encaissement_auto BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE operations ADD COLUMN IF NOT EXISTS fournisseur_id INTEGER REFERENCES fournisseurs(id) ON DELETE SET NULL;
    CREATE TABLE IF NOT EXISTS reglements (
      id SERIAL PRIMARY KEY,
      operation_id INTEGER NOT NULL REFERENCES operations(id) ON DELETE CASCADE,
      date_reg DATE,
      montant NUMERIC(12,2) NOT NULL,
      paiement TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_reglements_op ON reglements(operation_id);
    CREATE TABLE IF NOT EXISTS moyens_entite (
      entite_id INTEGER NOT NULL REFERENCES entites(id) ON DELETE CASCADE,
      paiement TEXT NOT NULL,
      actif BOOLEAN NOT NULL DEFAULT TRUE,
      PRIMARY KEY (entite_id, paiement)
    );
    CREATE TABLE IF NOT EXISTS "session" (
      "sid" varchar NOT NULL COLLATE "default" PRIMARY KEY,
      "sess" json NOT NULL,
      "expire" timestamp(6) NOT NULL
    );
    CREATE INDEX IF NOT EXISTS "IDX_session_expire" ON "session" ("expire");
  `);

  // Un lot interrompu par un redémarrage du serveur est marqué en erreur.
  await pool.query("UPDATE lots SET statut='interrompu' WHERE statut='en_cours'");
  // Ménage : lots entièrement traités depuis plus de 7 jours.
  await pool.query(`DELETE FROM depots d USING lots l WHERE d.lot_id = l.id AND l.created_at < NOW() - INTERVAL '7 days'
    AND d.statut <> 'facturette'
    AND NOT EXISTS (SELECT 1 FROM depots d2 WHERE d2.lot_id = l.id AND d2.statut = 'a_valider')`);
  // Les facturettes CB en attente de leur opération sont conservées.
  await pool.query("DELETE FROM depots WHERE lot_id IS NULL AND statut <> 'facturette'");
  await pool.query("UPDATE operations SET paiement='Virement / prélèvement CIC' WHERE paiement='Virement / prélèvement'");
  await pool.query("UPDATE operations SET livraison='Livré' WHERE livraison='Livré en totalité'");
  await pool.query("UPDATE operations SET reglement = CASE reglement WHEN 'À régler' THEN 'Non réglé' WHEN 'Déjà réglé' THEN 'Réglé' WHEN 'Réglé en totalité' THEN 'Réglé' ELSE reglement END WHERE reglement IN ('À régler','Déjà réglé','Réglé en totalité')");
  await pool.query(`UPDATE emails_recus SET statut='pas_facture'
    WHERE statut IN ('en_cours','traite') AND (de ILIKE '%@accounts.google.com>%' OR de ILIKE '%mail-noreply@google.com>%')`);
  // Mode de récupération déduit des réglages existants (une seule fois).
  // Simple and New : exercice du 1er octobre au 30 septembre (les autres : année civile).
  await pool.query('CREATE TABLE IF NOT EXISTS app_config (cle TEXT PRIMARY KEY, valeur TEXT NOT NULL)');
  if (!(await pool.query("SELECT 1 FROM app_config WHERE cle='exercice_san'")).rows[0]) {
    await pool.query("UPDATE entites SET debut_exercice = 10 WHERE nom = 'Simple and New'");
    await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('exercice_san', '1') ON CONFLICT DO NOTHING");
  }
  // Modèle de facture de vente de Simple and New (d'après les factures F120 à F128) ; numérotation reprise à F129.
  if (!(await pool.query("SELECT 1 FROM app_config WHERE cle='factures_san'")).rows[0]) {
    const fs = require('fs'), path = require('path');
    const logo = fs.readFileSync(path.join(__dirname, 'public', 'logos', 'simple-and-new.png'));
    await pool.query(`UPDATE entites SET facture_prefixe = 'F', facture_prochain = 129,
        facture_tva_intra = 'FR 79 539377705', facture_mention_tva = 'TVA collectée sur les encaissements',
        facture_banque = $1, facture_conditions = '30 jours date de facture', facture_penalites = $2, facture_pied = $3,
        logo = $4, logo_type = 'image/png'
      WHERE nom = 'Simple and New'`,
      ['CIC - Paris Les Ternes\n(FR 76) 30066 – 10181 – 00020140901 - 80',
        "En cas de retard de paiement, les pénalités seront calculées sur la base de 1,5 fois et demi le taux d'intérêt légal, par jour de retard.\nEn outre, une pénalité forfaitaire de 40 euros sera due au titre des frais de recouvrement.",
        'SIMPLE AND NEW - SAS au capital de 10 000 euros - 539 377 705 RCS NANTERRE\nSIRET : 539 377 705 00022; N°TVA intracommunautaire : FR79539377705\n16 rue Tony Garnier – 92100 Boulogne-Billancourt\nIBAN : FR76 3006 6101 8100 0201 4090 180',
        logo]);
    await pool.query(`UPDATE entites SET facture_prefixe = COALESCE(facture_prefixe, CASE nom WHEN 'SCI E NIZARD' THEN 'SCI-' ELSE nom || '-' END)
      WHERE nom <> 'Simple and New'`);
    await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('factures_san', '1') ON CONFLICT DO NOTHING");
  }
  // Logo Simple and New aux proportions du site internet (l'ancien fichier était écrasé horizontalement).
  if (!(await pool.query("SELECT 1 FROM app_config WHERE cle='logo_san_4'")).rows[0]) {
    const fs = require('fs'), path = require('path');
    await pool.query("UPDATE entites SET logo=$1, logo_type='image/png' WHERE nom='Simple and New'",
      [fs.readFileSync(path.join(__dirname, 'public', 'logos', 'simple-and-new.png'))]);
    await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('logo_san_4', '1') ON CONFLICT DO NOTHING");
  }
  // Ventes : prospects (avec commentaires) → devis → facture. Numérotation des devis propre à chaque société.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS prospects (
      id SERIAL PRIMARY KEY, entite_id INTEGER NOT NULL REFERENCES entites(id), nom TEXT NOT NULL, contact TEXT, email TEXT, telephone TEXT,
      adresse TEXT, tva TEXT, client_entite_id INTEGER REFERENCES entites(id), statut TEXT NOT NULL DEFAULT 'a_contacter',
      prochaine_action DATE, prochaine_action_txt TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS prospect_commentaires (
      id SERIAL PRIMARY KEY, prospect_id INTEGER NOT NULL REFERENCES prospects(id) ON DELETE CASCADE, texte TEXT NOT NULL,
      auteur TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS devis (
      id SERIAL PRIMARY KEY, entite_id INTEGER NOT NULL REFERENCES entites(id), numero TEXT, prospect_id INTEGER REFERENCES prospects(id) ON DELETE SET NULL,
      date DATE, validite_jours INTEGER NOT NULL DEFAULT 30, client_nom TEXT, client_adresse TEXT, client_tva TEXT, client_entite_id INTEGER REFERENCES entites(id),
      bon_commande TEXT, lignes JSONB NOT NULL DEFAULT '[]', frais JSONB NOT NULL DEFAULT '[]', taux_tva NUMERIC(5,2) NOT NULL DEFAULT 20,
      acompte NUMERIC(12,2) NOT NULL DEFAULT 0, conditions TEXT, statut TEXT NOT NULL DEFAULT 'brouillon', facture_id INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE (entite_id, numero));
    ALTER TABLE entites ADD COLUMN IF NOT EXISTS devis_prefixe TEXT;
    ALTER TABLE entites ADD COLUMN IF NOT EXISTS devis_prochain INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE factures_vente ADD COLUMN IF NOT EXISTS devis_id INTEGER;
    ALTER TABLE factures_vente ADD COLUMN IF NOT EXISTS client_entite_id INTEGER;
    ALTER TABLE factures_vente ADD COLUMN IF NOT EXISTS charge_operation_id INTEGER;
    ALTER TABLE factures_vente ADD COLUMN IF NOT EXISTS titre TEXT;
    ALTER TABLE factures_vente ADD COLUMN IF NOT EXISTS sans_ecriture BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE devis ADD COLUMN IF NOT EXISTS titre TEXT;
    CREATE TABLE IF NOT EXISTS pennylane_envois (
      id SERIAL PRIMARY KEY,
      type TEXT NOT NULL CHECK (type IN ('vente','achat')),
      objet_id INTEGER NOT NULL,
      entite_id INTEGER,
      statut TEXT NOT NULL,            -- envoye | deja (déjà présente dans Pennylane) | erreur
      pennylane_id BIGINT,
      erreur TEXT,
      envoye_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (type, objet_id));
    CREATE TABLE IF NOT EXISTS pennylane_tiers (
      entite_id INTEGER NOT NULL,
      sens TEXT NOT NULL,              -- client | fournisseur
      cle TEXT NOT NULL,
      pennylane_id BIGINT NOT NULL,
      PRIMARY KEY (entite_id, sens, cle));
  `);
  await pool.query(`UPDATE entites SET devis_prefixe = 'D-' || CASE nom WHEN 'Simple and New' THEN 'SAN' WHEN 'SCI E NIZARD' THEN 'SCI' WHEN 'Memmi' THEN 'MEM'
      ELSE upper(nom) END || '-' WHERE devis_prefixe IS NULL`);
  // Numérotation des devis continue (sans année) ; Simple and New reprend après D338.
  if (!(await pool.query("SELECT 1 FROM app_config WHERE cle='devis_num_continu'")).rows[0]) {
    await pool.query(`UPDATE devis d SET numero = 'D-SAN-' || (338 + sub.rang) FROM (
        SELECT d2.id, row_number() OVER (ORDER BY d2.id) AS rang FROM devis d2 JOIN entites e ON e.id = d2.entite_id WHERE e.nom = 'Simple and New') sub
      WHERE d.id = sub.id`);
    await pool.query(`UPDATE entites SET devis_prochain = 339 + (SELECT count(*) FROM devis WHERE entite_id = entites.id) WHERE nom = 'Simple and New'`);
    await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('devis_num_continu', '1') ON CONFLICT DO NOTHING");
  }
  await pool.query(`UPDATE entites SET facture_adresse = E'16 rue Tony Garnier\n92100 Boulogne-Billancourt' WHERE nom = 'Simple and New' AND facture_adresse IS NULL`);
  // Factures de vente Simple and New : la numérotation reprend à F132 (la première facture émise, F129, devient F132).
  if (!(await pool.query("SELECT 1 FROM app_config WHERE cle='factures_san_f132'")).rows[0]) {
    const { rows: san } = await pool.query("SELECT id FROM entites WHERE nom = 'Simple and New'");
    if (san[0]) {
      const sid = san[0].id;
      const { rows: f } = await pool.query("SELECT id, operation_id, charge_operation_id FROM factures_vente WHERE entite_id=$1 AND numero='F129'", [sid]);
      const { rows: pris } = await pool.query("SELECT 1 FROM factures_vente WHERE entite_id=$1 AND numero IN ('F130','F131','F132')", [sid]);
      if (f[0] && !pris[0]) {
        await pool.query("UPDATE factures_vente SET numero='F132' WHERE id=$1", [f[0].id]);
        const ops = [f[0].operation_id, f[0].charge_operation_id].filter(Boolean);
        if (ops.length) {
          await pool.query(`UPDATE operations SET numero_facture='F132', libelle=replace(libelle, 'F129', 'F132'), notes=replace(notes, 'F129', 'F132')
            WHERE id = ANY($1)`, [ops]);
        }
      }
      await pool.query('UPDATE entites SET facture_prochain = GREATEST(facture_prochain, 133) WHERE id=$1', [sid]);
    }
    await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('factures_san_f132', '1') ON CONFLICT DO NOTHING");
  }
  // BIC / SWIFT du CIC (code banque 30066) ajouté sous l'IBAN de Simple and New sur les factures.
  await pool.query(`UPDATE entites SET facture_banque = facture_banque || E'\nBIC / SWIFT : CMCIFRPP'
    WHERE nom = 'Simple and New' AND facture_banque ~ '30066' AND facture_banque !~* '(BIC|SWIFT)'`);
  // Virements Stripe reçus : comptés en revenus automatiquement.
  await pool.query(`UPDATE fournisseurs SET encaissement_auto = TRUE WHERE cle ~ '(^| )stripe( |$)' AND NOT encaissement_auto`);
  // « Sans facture » fusionné dans « Rien à faire ».
  await pool.query(`UPDATE fournisseurs SET mode = 'rien' WHERE mode = 'auto'`);
  await pool.query(`UPDATE fournisseurs SET mode = CASE WHEN ecriture_auto THEN 'rien' WHEN recup_annuelle THEN 'session'
    WHEN automatise THEN 'email' END WHERE mode IS NULL AND (ecriture_auto OR recup_annuelle OR automatise)`);
  // Organismes sans facture : leurs prélèvements deviennent des écritures automatiques.
  await pool.query(`UPDATE fournisseurs SET ecriture_auto = TRUE, mode = COALESCE(mode, 'rien')
    WHERE NOT ecriture_auto AND NOT modifie_main AND cle ~ '(^| )(urssaf|dgfip|sie|impots|tresor public)( |$)'`);
  for (const nom of ENTITES) {
    await pool.query('INSERT INTO entites (nom) VALUES ($1) ON CONFLICT DO NOTHING', [nom]);
  }
  // Moyens de paiement par société (modifiables dans Administration). AMEX : Simple and New uniquement par défaut.
  await pool.query(`INSERT INTO moyens_entite (entite_id, paiement, actif)
    SELECT e.id, p.p, NOT (p.p = 'AMEX' AND e.nom <> 'Simple and New')
    FROM entites e CROSS JOIN unnest($1::text[]) AS p(p)
    ON CONFLICT DO NOTHING`, [['CB CIC', 'AMEX', 'Avance CC', 'Virement / prélèvement CIC', 'Autre']]);
  // Cartes AMEX : …1001 Simple and New, …1003 carte personnelle (avance en compte courant), …1006 Memmi.
  await pool.query(`INSERT INTO cartes (numero, paiement, entite) VALUES ('1001','AMEX','Simple and New'), ('1003','Avance CC',NULL), ('1006','AMEX','Memmi')
    ON CONFLICT (numero) DO UPDATE SET paiement=EXCLUDED.paiement, entite=EXCLUDED.entite`);
  // Banque Populaire et BNP : seulement Memmi.
  await pool.query(`INSERT INTO moyens_entite (entite_id, paiement, actif)
    SELECT e.id, p.p, e.nom = 'Memmi' FROM entites e CROSS JOIN unnest($1::text[]) AS p(p)
    ON CONFLICT DO NOTHING`, [['CB Banque Pop', 'Virement Banque Pop', 'Virement BNP']]);
  // Memmi a une carte AMEX, pas de compte ni de carte CIC (une seule fois : réglable ensuite dans Administration).
  // Début de l'analyse par société : les lignes de relevé antérieures sont hors exercice (ni à rapprocher, ni écritures auto).
  await pool.query('ALTER TABLE entites ADD COLUMN IF NOT EXISTS debut_analyse DATE');
  await pool.query(`UPDATE entites SET debut_analyse = CASE nom WHEN 'Simple and New' THEN DATE '2025-10-01' ELSE DATE '2026-01-01' END
    WHERE nom IN ('Simple and New', 'LMF', 'BMG', 'SCI E NIZARD') AND debut_analyse IS NULL`);
  // BMG clôture au 30/09 comme Simple and New : exercice et analyse à partir du 01/10/2025.
  if (!(await pool.query("SELECT 1 FROM app_config WHERE cle='exercice_bmg'")).rows[0]) {
    await pool.query("UPDATE entites SET debut_exercice = 10, debut_analyse = DATE '2025-10-01' WHERE nom = 'BMG'");
    await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('exercice_bmg', '1') ON CONFLICT DO NOTHING");
  }
  // Soldes intergroup et comptes courants à la dernière clôture (bilans Cattan) : point de départ du suivi.
  // debiteur / creancier : id de société, ou -1 pour l'associé (compte courant).
  await pool.query(`CREATE TABLE IF NOT EXISTS soldes_ouverture (id SERIAL PRIMARY KEY, debiteur INT NOT NULL, creancier INT NOT NULL,
    montant NUMERIC(14,2) NOT NULL, date_cloture DATE NOT NULL, source TEXT)`);
  if (!(await pool.query("SELECT 1 FROM app_config WHERE cle='soldes_ouverture_1'")).rows[0]) {
    const id = async (n) => (await pool.query('SELECT id FROM entites WHERE nom=$1', [n])).rows[0].id;
    const [san, lmf, bmg, sci] = [await id('Simple and New'), await id('LMF'), await id('BMG'), await id('SCI E NIZARD')];
    const lignes = [
      [sci, san, 51332, '2025-09-30', 'Bilan SaN au 30/09/2025 — 267120 Créances SCI'],
      [bmg, san, 684, '2025-09-30', 'Bilans SaN et BMG au 30/09/2025 — 467200 / 467100'],
      [san, -1, 57003, '2025-09-30', 'Bilan SaN au 30/09/2025 — 455170 Compte courant Emmanuel Nizard'],
      [bmg, -1, 2, '2025-09-30', 'Bilan BMG au 30/09/2025 — 455100 Associés'],
      [san, lmf, 52140, '2025-12-31', 'Bilan LMF au 31/12/2025 — 467100 Factures LMF payées par S&N'],
      [bmg, lmf, 23259, '2025-12-31', 'Bilans BMG au 30/09/2025 et LMF au 31/12/2025 — 171000 / 455000001'],
      [lmf, -1, 1372, '2025-12-31', 'Bilan LMF au 31/12/2025 — 455000 Emmanuel Nizard'],
    ];
    for (const l of lignes) await pool.query('INSERT INTO soldes_ouverture (debiteur, creancier, montant, date_cloture, source) VALUES ($1,$2,$3,$4,$5)', l);
    await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('soldes_ouverture_1', '1') ON CONFLICT DO NOTHING");
  }
  // Mouvements de compte courant / intergroup saisis à la main (virement absent des relevés chargés dans le logiciel).
  await pool.query(`CREATE TABLE IF NOT EXISTS mouvements_manuels (id SERIAL PRIMARY KEY, date DATE NOT NULL, nature TEXT NOT NULL,
    debiteur INT NOT NULL, creancier INT NOT NULL, montant NUMERIC(14,2) NOT NULL, libelle TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  if (!(await pool.query("SELECT 1 FROM app_config WHERE cle='remb_cc_dec2026'")).rows[0]) {
    const ids = Object.fromEntries((await pool.query("SELECT nom, id FROM entites WHERE nom IN ('Memmi', 'LMF')")).rows.map((r) => [r.nom, r.id]));
    // debiteur -1 (associé) / creancier société : le remboursement réduit ce que la société doit à l'associé.
    if (ids.Memmi) await pool.query(`INSERT INTO mouvements_manuels (date, nature, debiteur, creancier, montant, libelle)
      VALUES ('2026-12-09', 'Remboursement du compte courant', -1, $1, 10000, 'Memmi → compte courant Emmanuel Nizard (« RBT CC E. NIZAR »)')`, [ids.Memmi]);
    if (ids.LMF) await pool.query(`INSERT INTO mouvements_manuels (date, nature, debiteur, creancier, montant, libelle)
      VALUES ('2026-12-25', 'Remboursement du compte courant', -1, $1, 3800, 'LMF → compte courant Emmanuel Nizard (date à confirmer avec le relevé)')`, [ids.LMF]);
    await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('remb_cc_dec2026', '1') ON CONFLICT DO NOTHING");
  }
  // Invitation : l'utilisateur créé reçoit un lien pour choisir son mot de passe.
  await pool.query(`ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS invitation_hash TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS invitation_expire TIMESTAMPTZ;`);
  if (!(await pool.query("SELECT 1 FROM app_config WHERE cle='remb_cc_memmi_20261229'")).rows[0]) {
    const { rows: m } = await pool.query("SELECT id FROM entites WHERE nom = 'Memmi'");
    if (m[0]) await pool.query(`INSERT INTO mouvements_manuels (date, nature, debiteur, creancier, montant, libelle)
      VALUES ('2026-12-29', 'Remboursement du compte courant', -1, $1, 5800, 'Memmi → compte courant Emmanuel Nizard (virement du 29/12/2026)')`, [m[0].id]);
    await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('remb_cc_memmi_20261229', '1') ON CONFLICT DO NOTHING");
  }
  // Factures LMF → Simple and New ramenées à la seule part de Léon (coût réel, calcul CREG du 21/12/2026) :
  // 2024 : 65 473,64 € HT (LMF-PS-1) ; 2025 : 72 414,75 € HT = LMF-PS-2 (30 000) + LMF-PS-3 (42 414,75).
  if (!(await pool.query("SELECT 1 FROM app_config WHERE cle='lmf_ps_montants_leon'")).rows[0]) {
    const { rows: lmf } = await pool.query("SELECT id FROM entites WHERE nom = 'LMF'");
    if (lmf[0]) {
      for (const [num, ht] of [['LMF-PS-1', 65473.64], ['LMF-PS-3', 42414.75]]) {
        await pool.query(`UPDATE factures_vente SET lignes = jsonb_build_array(jsonb_build_object('designation', lignes->0->>'designation', 'montant', $1::numeric))
          WHERE entite_id = $2 AND numero = $3 AND jsonb_array_length(lignes) = 1`, [ht, lmf[0].id, num]);
      }
      // Dette de Simple and New envers LMF au 31/12/2025 : 165 466,07 € TTC au lieu de 408 000 €.
      await pool.query(`UPDATE soldes_ouverture SET montant = 165466.07,
          source = 'Factures LMF-PS-1 à 3 (déjà comptabilisées en 418 LMF / 408 SaN) : 2024 78 568,37 + 2025 36 000 + complément 2025 50 897,70 TTC'
        WHERE montant = 408000 AND creancier = $1`, [lmf[0].id]);
    }
    await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('lmf_ps_montants_leon', '1') ON CONFLICT DO NOTHING");
  }
  // Demande CREG du 30/12/2026 : 2025 facturé en une seule facture LMF-PS-2 (72 414,75 € HT) ; LMF-PS-3 annulée.
  if (!(await pool.query("SELECT 1 FROM app_config WHERE cle='lmf_ps2_unique_2025'")).rows[0]) {
    const { rows: lmf } = await pool.query("SELECT id FROM entites WHERE nom = 'LMF'");
    if (lmf[0]) {
      await pool.query(`UPDATE factures_vente SET lignes = jsonb_build_array(jsonb_build_object('designation', lignes->0->>'designation', 'montant', 72414.75::numeric))
        WHERE entite_id = $1 AND numero = 'LMF-PS-2' AND jsonb_array_length(lignes) = 1`, [lmf[0].id]);
      await pool.query("UPDATE factures_vente SET statut = 'annulee' WHERE entite_id = $1 AND numero = 'LMF-PS-3'", [lmf[0].id]);
      await pool.query(`UPDATE soldes_ouverture SET source = 'Factures LMF-PS-1 et 2 (déjà comptabilisées en 418 LMF / 408 SaN) : 2024 78 568,37 + 2025 86 897,70 TTC ; LMF-PS-3 annulée'
        WHERE montant = 165466.07 AND creancier = $1`, [lmf[0].id]);
    }
    await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('lmf_ps2_unique_2025', '1') ON CONFLICT DO NOTHING");
  }
  await pool.query(`CREATE OR REPLACE FUNCTION hors_exercice(cpt INT, d DATE) RETURNS BOOLEAN LANGUAGE sql STABLE AS
    $$ SELECT COALESCE((SELECT d < e.debut_analyse FROM comptes c JOIN entites e ON e.id = c.entite_id WHERE c.id = cpt), FALSE) $$`);
  if (!(await pool.query("SELECT 1 FROM app_config WHERE cle='moyens_memmi_1'")).rows[0]) {
    await pool.query(`UPDATE moyens_entite m SET actif = (m.paiement IN ('AMEX', 'Avance CC', 'Autre'))
      FROM entites e WHERE e.id=m.entite_id AND e.nom='Memmi'`);
    await pool.query("INSERT INTO app_config (cle, valeur) VALUES ('moyens_memmi_1', '1') ON CONFLICT DO NOTHING");
  }

  const cats = ['Ventes / honoraires', 'Loyers perçus', 'Achats', 'Sous-traitance', 'Loyers & charges',
    'Honoraires (comptable, avocat…)', 'Assurances', 'Banque & frais', 'Télécom & logiciels',
    'Déplacements', 'Impôts & taxes', 'Salaires & charges sociales', 'Travaux & entretien', 'Divers'];
  // Documents hors de nos sociétés (cabinet de Jess) : envoyés par email puis retirés du logiciel.
  await pool.query(`INSERT INTO destinations_hors (nom, email, ordre)
    SELECT v.nom, 'e.nizard@gmail.com', v.o FROM (VALUES ('Cabinet de Jess', 1)) v(nom, o)
    WHERE NOT EXISTS (SELECT 1 FROM destinations_hors)`);
  // Memmi est devenue une société traitée ici : ce n'est plus une destination « hors compta ».
  await pool.query("DELETE FROM destinations_hors WHERE nom ILIKE 'memmi%'");
  // Repas et réceptions (clients, prospects) : catégorie à part, soumise aux règles de justification.
  await pool.query("INSERT INTO categories (nom) SELECT 'Repas & réceptions' WHERE NOT EXISTS (SELECT 1 FROM categories WHERE nom='Repas & réceptions')");
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM categories');
  if (rows[0].n === 0) {
    for (const nom of cats) {
      await pool.query('INSERT INTO categories (nom) VALUES ($1) ON CONFLICT DO NOTHING', [nom]);
    }
  }
}

module.exports = { pool, init };
