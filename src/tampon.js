// Mentions ajoutées sur le justificatif (PDF ou image) quand le document ne porte pas la société ou le moyen de
// paiement et qu'ils ont été saisis dans le formulaire : tampon en haut à droite de la première page.
// Le fichier d'origine est conservé (justif_orig) : le tampon est refait à chaque enregistrement, sans s'empiler.
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const sharp = require('sharp');
const { pool } = require('./db');
const analyse = require('./analyse');

// Caractères que la police standard du PDF ne sait pas écrire (hors Windows-1252) : remplacés.
const WINANSI = /[^\x20-\x7E\u00A0-\u00FF€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]/g;

// Justificatif (PDF, ou image convertie en PDF) suivi d'une page « TRADUCTION EN FRANÇAIS ».
async function ajouterTraduction(buffer, type, traduction) {
  const doc = /pdf/.test(type) ? await PDFDocument.load(buffer, { ignoreEncryption: true }) : await PDFDocument.create();
  const A4 = [595.28, 841.89], marge = 50;
  if (!/pdf/.test(type)) {
    const jpg = await sharp(buffer).rotate().jpeg({ quality: 88 }).toBuffer();
    const img = await doc.embedJpg(jpg);
    const k = Math.min((A4[0] - 2 * marge) / img.width, (A4[1] - 2 * marge) / img.height, 1);
    const p = doc.addPage(A4);
    p.drawImage(img, { x: (A4[0] - img.width * k) / 2, y: A4[1] - marge - img.height * k, width: img.width * k, height: img.height * k });
  }
  const gras = await doc.embedFont(StandardFonts.HelveticaBold), font = await doc.embedFont(StandardFonts.Helvetica);
  const taille = 10, inter = 13.5, largeur = A4[0] - 2 * marge;
  // Lignes coupées à la largeur de la page.
  const lignes = [];
  for (const ligne of String(traduction).replace(/\r/g, '').split('\n')) {
    const brut = ligne.replace(/→/g, '->').replace(WINANSI, '?');
    let cur = '';
    for (const mot of brut.split(/(\s+)/)) {
      if (font.widthOfTextAtSize(cur + mot, taille) > largeur && cur.trim()) { lignes.push(cur.trimEnd()); cur = mot.trimStart(); } else cur += mot;
    }
    lignes.push(cur);
  }
  let page = null, y = 0;
  const nouvellePage = (titre) => {
    page = doc.addPage(A4); y = A4[1] - marge;
    page.drawText(titre, { x: marge, y: y - 16, size: 16, font: gras, color: rgb(0.48, 0.2, 0.09) });
    y -= 40;
  };
  nouvellePage('TRADUCTION EN FRANÇAIS');
  for (const l of lignes) {
    if (y < marge) nouvellePage('TRADUCTION EN FRANÇAIS (suite)');
    page.drawText(l, { x: marge, y, size: taille, font });
    y -= inter;
  }
  return Buffer.from(await doc.save());
}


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
async function tamponner(opId, libPaiement, { attendre = false } = {}) {
  const { rows } = await pool.query(`SELECT o.justif_data, o.justif_orig, o.justif_type, o.paiement, o.doc_a_societe, o.doc_a_paiement, o.invites, o.objet, o.doc_a_invites, o.note_tampon,
      o.type_document, o.traduction, o.justif_orig_type, e.nom AS entite FROM operations o LEFT JOIN entites e ON e.id = o.entite_id WHERE o.id = $1`, [opId]);
  const o = rows[0];
  if (!o || !o.justif_data) return;
  const base = o.justif_orig || o.justif_data;
  // Type du fichier d'origine (le justificatif peut avoir été converti en PDF pour y ajouter la traduction).
  const type = (o.justif_orig ? o.justif_orig_type : null) || o.justif_type || '';
  if (!/pdf|^image\/(jpe?g|png|webp)/.test(type)) return;
  // Ticket : langue détectée une fois ; s'il n'est pas en français, traduction ajoutée en dernière page.
  // La détection se fait en arrière-plan (sauf attendre) pour ne pas ralentir l'enregistrement : le tampon est refait ensuite.
  if (o.type_document === 'ticket' && o.traduction === null) {
    const detecter = async () => {
      try {
        const t = await analyse.traduire(base, type);
        await pool.query('UPDATE operations SET traduction=$1 WHERE id=$2 AND traduction IS NULL', [t.traduction || '', opId]);
        return true;
      } catch (e) { console.error(`Traduction opération ${opId} :`, e.message); return false; }
    };
    if (attendre) { if (await detecter()) return tamponner(opId, libPaiement); }
    else setImmediate(async () => { if (await detecter()) await tamponner(opId, libPaiement); });
  }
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
    let data = !lignes.length ? base : /pdf/.test(type) ? await tamponPdf(base, lignes) : await tamponImage(base, type, lignes);
    let typeFinal = type;
    if (o.traduction) { data = await ajouterTraduction(data, type, o.traduction); typeFinal = 'application/pdf'; }
    await pool.query('UPDATE operations SET justif_orig = $1, justif_data = $2, justif_type = $3, justif_orig_type = $4 WHERE id = $5',
      [base, data, typeFinal, type, opId]);
  } catch (e) {
    console.error(`Tampon opération ${opId} :`, e.message);
  }
}

module.exports = { tamponner };
