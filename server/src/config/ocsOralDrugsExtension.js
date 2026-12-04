/**
 * Oral Drugs rows for OCS master warehouse upsert.
 *
 * The original PDF list is available for reference. The active seed uses the
 * current names for products also maintained by inventory alignment.
 */
const { ocsOralDrugsPdfCatalog, oralDrug } = require("./ocsOralDrugsPdfCatalog");

const oralDrugCatalogueReplacements = [
  { name: "Celestene Drops", aliases: ["Celestene", "Celestene 0.05%"], restorePreviousWithdrawal: true },
  { name: "Sachet Nugene", aliases: ["Nugene O", "Nugene -O"] },
  { name: "Tab Zocin (Azithromycin)", aliases: ["Azithro tablets"] },
];

const oralDrugCatalogueAdditions = [
  ...oralDrugCatalogueReplacements.map(({ name }) => ({ name })),
  { name: "Sachet Monuril 3g", aliases: ["Monuril 3g", "Sachet Monuril"] },
  { name: "Aclav 500mg/62.5mg" },
  { name: "Duphalac Syrup" },
];

const replacedNames = new Set(
  [...oralDrugCatalogueAdditions, ...oralDrugCatalogueReplacements].flatMap(({ aliases = [] }) => aliases),
);
const ocsOralDrugsExtension = [
  ...ocsOralDrugsPdfCatalog.filter(({ name }) => !replacedNames.has(name)),
  ...oralDrugCatalogueAdditions.map(({ name }) => oralDrug(name, 0, 0)),
];

module.exports = {
  ocsOralDrugsExtension,
  ocsOralDrugsPdfCatalog,
  oralDrugCatalogueAdditions,
  oralDrugCatalogueReplacements,
};
