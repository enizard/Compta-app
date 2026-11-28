// Règles de justification des achats (droit fiscal français, à faire valider par l'expert-comptable) :
// - repas / réception : noms, fonctions et sociétés des invités + objet du rendez-vous (déduction et TVA) ;
//   repas pris seul : TVA non récupérable ;
// - au-delà de 150 € HT : facture au nom de la société obligatoire, un ticket de caisse ne suffit pas ;
// - ticket de carte bancaire ou reçu de paiement seul : ne permet pas de récupérer la TVA ;
// - ticket de restaurant : TVA détaillée (HT, taux, montant) nécessaire pour la récupérer.
const estRepas = (categorie) => /repas|r[ée]ception/i.test(categorie || '');

function conformite(o) {
  if (!o || o.type !== 'depense') return [];
  const m = [];
  const ht = Number(o.montant_ttc || 0) - Number(o.tva || 0);
  const doc = o.type_document || '';
  if (estRepas(o.categorie)) {
    if (!o.invites) m.push('Repas / réception : indiquez les noms, fonctions et sociétés des invités (sinon déduction contestable et TVA non récupérable).');
    if (!o.objet) m.push('Repas / réception : indiquez l\'objet du rendez-vous.');
    if (doc === 'ticket' && !Number(o.tva)) m.push('Ticket de restaurant sans détail de TVA : TVA non récupérable, demandez une note détaillée ou une facture.');
  }
  if (ht > 150 && ['ticket', 'facturette', 'recu'].includes(doc)) m.push('Plus de 150 € HT : une facture au nom de la société est obligatoire, un ticket ne suffit pas.');
  if (['facturette', 'recu'].includes(doc) && !(ht > 150)) m.push('Seule une preuve de paiement (ticket CB / reçu) : demandez la facture pour récupérer la TVA.');
  return m;
}

// Équivalent SQL (filtre « À compléter » de la liste des achats).
const SQL_A_COMPLETER = `o.type = 'depense' AND (
  (c.nom ~* 'repas|r[ée]ception' AND (COALESCE(o.invites, '') = '' OR COALESCE(o.objet, '') = '' OR (o.type_document = 'ticket' AND COALESCE(o.tva, 0) = 0)))
  OR (o.montant_ttc - COALESCE(o.tva, 0) > 150 AND o.type_document IN ('ticket', 'facturette', 'recu'))
  OR o.type_document IN ('facturette', 'recu'))`;

module.exports = { conformite, estRepas, SQL_A_COMPLETER };
