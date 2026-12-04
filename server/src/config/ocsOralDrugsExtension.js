/**
 * Oral Drugs rows for OCS master warehouse upsert.
 *
 * The original PDF list is available for reference. The active seed uses the
 * current names for products also maintained by inventory alignment.
 */
const { ocsOralDrugsPdfCatalog, oralDrug } = require("./ocsOralDrugsPdfCatalog");

const oralDrugCatalogueAdditions = [
  { name: "Tab Zocin (Azithromycin)" },
  { name: "Sachet Monuril 3g", aliases: ["Monuril 3g", "Sachet Monuril"] },
  { name: "Aclav 500mg/62.5mg" },
  { name: "Duphalac Syrup" },
  { name: "Sachet Nugene", aliases: ["Nugene -O"] },
];

const withdrawnOralDrugNames = ["Azithro tablets", "Celestene Drops", "Nugene O"];
const replacedNames = new Set(oralDrugCatalogueAdditions.flatMap(({ aliases = [] }) => aliases));
const ocsOralDrugsExtension = [
  ...ocsOralDrugsPdfCatalog.filter(({ name }) => !replacedNames.has(name) && !withdrawnOralDrugNames.includes(name)),
  ...oralDrugCatalogueAdditions.map(({ name }) => oralDrug(name, 0, 0)),
];

module.exports = {
  ocsOralDrugsExtension,
  ocsOralDrugsPdfCatalog,
  oralDrugCatalogueAdditions,
  withdrawnOralDrugNames,
};
