// Sociétés du groupe reconnues dans les libellés bancaires (Memmi : société du groupe dont la compta n'est pas tenue ici).
const MOTIFS_ENTITES = [
  [/MASQUE\s*FRAN|\bLMF\b/i, 'LMF'],
  [/SIMPLE\s*(AND|&|ET)?\s*NEW/i, 'Simple and New'],
  [/\bBMG\b/i, 'BMG'],
  [/SCI\s*E?\s*NIZARD|NIZARD\s*SCI/i, 'SCI E NIZARD'],
  [/MEMMI/i, 'Memmi'],
];
// Virement qui règle une facture intergroup : à rapprocher normalement avec la facture.
const FACTURE = /FACT|\bINV(OICE)?\b|\bF\d{3,}\b/i;
// Société du groupe citée par le libellé (autre que celle du compte), ou null.
function autreSociete(libelle, nomSocieteCompte) {
  const m = MOTIFS_ENTITES.find(([re, n]) => re.test(libelle || '') && n !== nomSocieteCompte);
  return m ? m[1] : null;
}
module.exports = { MOTIFS_ENTITES, FACTURE, autreSociete };
