// Mentions ajoutées sur le justificatif (PDF ou image) quand le document ne porte pas la société ou le moyen de
// paiement et qu'ils ont été saisis dans le formulaire : tampon en haut à droite de la première page.
// Le fichier d'origine est conservé (justif_orig) : le tampon est refait à chaque enregistrement, sans s'empiler.
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const sharp = require('sharp');
const { pool } = require('./db');

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function tamponPdf(buffer, lignes) {
  const doc = await PDFDocument.load(buffer, { ignoreEncryption: true });
  const page = doc.getPage(0);
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  const { width, height } = page.getSize();
  const taille = Math.max(8, Math.min(12, width / 55));
  const larg = Math.max(...lignes.map((l) => font.widthOfTextAtSize(l, taille))) + taille * 1.6;
  const haut = lignes.length * taille * 1.35 + taille * 0.9;
  const x = width - larg - 12, y = height - haut - 12;
  page.drawRectangle({ x, y, width: larg, height: haut, color: rgb(1, 0.96, 0.75), borderColor: rgb(0.71, 0.33, 0.17), borderWidth: 1.2, opacity: 0.95 });
  lignes.forEach((l, i) => page.drawText(l, { x: x + taille * 0.8, y: y + haut - taille * (1.25 + i * 1.35), size: taille, font, color: rgb(0.48, 0.2, 0.09) }));
  return Buffer.from(await doc.save());
}

async function tamponImage(buffer, mimetype, lignes) {
  const img = sharp(buffer).rotate();
  const { width } = await img.metadata();
  const t = Math.max(14, Math.round(width / 40));
  const larg = Math.round(Math.max(...lignes.map((l) => l.length)) * t * 0.62 + t * 1.6);
  const haut = Math.round(lignes.length * t * 1.35 + t * 0.9);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${larg}" height="${haut}">
    <rect x="1" y="1" width="${larg - 2}" height="${haut - 2}" rx="${t / 3}" fill="#fff5bf" fill-opacity="0.95" stroke="#b5542c" stroke-width="2"/>
    ${lignes.map((l, i) => `<text x="${t * 0.8}" y="${t * (1.25 + i * 1.35)}" font-family="Arial, Helvetica, sans-serif" font-weight="bold" font-size="${t}" fill="#7a3416">${esc(l)}</text>`).join('')}
  </svg>`;
  const out = img.composite([{ input: Buffer.from(svg), top: 12, left: Math.max(0, width - larg - 12) }]);
  if (/png/.test(mimetype)) return out.png().toBuffer();
  if (/webp/.test(mimetype)) return out.webp().toBuffer();
  return out.jpeg({ quality: 90 }).toBuffer();
}

// libPaiement : libellé du moyen de paiement selon la société (fourni par le serveur).
async function tamponner(opId, libPaiement) {
  const { rows } = await pool.query(`SELECT o.justif_data, o.justif_orig, o.justif_type, o.paiement, o.doc_a_societe, o.doc_a_paiement, o.invites, o.objet, o.doc_a_invites, o.note_tampon,
      e.nom AS entite FROM operations o LEFT JOIN entites e ON e.id = o.entite_id WHERE o.id = $1`, [opId]);
  const o = rows[0];
  if (!o || !o.justif_data) return;
  const type = o.justif_type || '';
  if (!/pdf|^image\/(jpe?g|png|webp)/.test(type)) return;
  const base = o.justif_orig || o.justif_data;
  const lignes = [];
  if (!o.doc_a_societe && o.entite) lignes.push(`Société : ${o.entite}`);
  if (!o.doc_a_paiement && o.paiement && !/^Je ne sais/.test(o.paiement)) lignes.push(`Paiement : ${libPaiement(o.paiement, o.entite)}`);
  // Repas / réception : invités et objet (sauf s'ils sont déjà écrits sur le document), coupés en lignes courtes.
  const couper = (t, n = 60) => String(t).match(new RegExp(`.{1,${n}}(\\s|$)`, 'g')).map((x) => x.trim());
  if (o.invites && !o.doc_a_invites) couper(`Invités : ${o.invites}`).forEach((l) => lignes.push(l));
  if (o.objet && !o.doc_a_invites) couper(`Objet : ${o.objet}`).forEach((l) => lignes.push(l));
  // Remarque libre à porter sur le justificatif (ex. mention manuscrite erronée).
  if (o.note_tampon) couper(`Note : ${o.note_tampon}`).forEach((l) => lignes.push(l));
  try {
    const data = !lignes.length ? base : /pdf/.test(type) ? await tamponPdf(base, lignes) : await tamponImage(base, type, lignes);
    await pool.query('UPDATE operations SET justif_orig = $1, justif_data = $2 WHERE id = $3', [base, data, opId]);
  } catch (e) {
    console.error(`Tampon opération ${opId} :`, e.message);
  }
}

module.exports = { tamponner };
