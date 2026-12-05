export interface CatalogProductSeed {
  categoryId: string;
  categoryName: string;
  productId: string;
  sku: string;
  productName: string;
  currentPriceCents: number;
  description: string;
}

export const COMPANY_A_PRODUCTS: readonly CatalogProductSeed[] = [
  {
    categoryId: "cat_grains",
    categoryName: "Grains",
    productId: "prod_rice_5kg",
    sku: "SKU-RICE-5KG",
    productName: "Basmati Rice 5kg",
    currentPriceCents: 1300,
    description:
      "Aged long-grain aromatic white basmati rice in a 5kg woven sack, ideal for biryani, pulao, and restaurant bulk kitchens.",
  },
  {
    categoryId: "cat_grains",
    categoryName: "Grains",
    productId: "prod_flour_10kg",
    sku: "SKU-ATTA-10KG",
    productName: "Chakki Atta 10kg",
    currentPriceCents: 980,
    description:
      "Stone-milled whole wheat chakki atta flour in a 10kg bag for soft daily rotis, chapatis, parathas, and commercial bakeries.",
  },
  {
    categoryId: "cat_grains",
    categoryName: "Grains",
    productId: "prod_lentils_2kg",
    sku: "SKU-MASOOR-2KG",
    productName: "Red Masoor Lentils 2kg",
    currentPriceCents: 540,
    description:
      "Cleaned split red masoor lentils in a 2kg pantry pouch, quick-cooking plant protein staple for dals and hearty soups.",
  },
  {
    categoryId: "cat_grains",
    categoryName: "Grains",
    productId: "prod_sugar_5kg",
    sku: "SKU-SUGAR-5KG",
    productName: "Cane Sugar 5kg",
    currentPriceCents: 790,
    description:
      "Fine granulated refined cane sugar 5kg wholesale bag for tea stalls, confectioners, and beverage sweetening.",
  },
  {
    categoryId: "cat_oils",
    categoryName: "Oils",
    productId: "prod_oil_1l",
    sku: "SKU-OIL-1L",
    productName: "Sunflower Oil 1L",
    currentPriceCents: 900,
    description:
      "Light refined sunflower cooking oil 1L sealed bottle with high smoke point for everyday frying, sauteing, and salad dressings.",
  },
  {
    categoryId: "cat_oils",
    categoryName: "Oils",
    productId: "prod_ghee_2kg",
    sku: "SKU-GHEE-2KG",
    productName: "Pure Desi Ghee 2kg",
    currentPriceCents: 2500,
    description:
      "Traditional clarified butter desi ghee in a 2kg tin with rich nutty aroma for festive sweets, halwa, and slow-cooked curries.",
  },
  {
    categoryId: "cat_spices",
    categoryName: "Spices",
    productId: "prod_spice_turm",
    sku: "SKU-TURM-500G",
    productName: "Organic Turmeric 500g",
    currentPriceCents: 450,
    description:
      "High-curcumin organic ground turmeric haldi powder 500g resealable pack for vibrant golden curries and anti-inflammatory blends.",
  },
  {
    categoryId: "cat_spices",
    categoryName: "Spices",
    productId: "prod_spice_cumin",
    sku: "SKU-CUMIN-500G",
    productName: "Roasted Cumin 500g",
    currentPriceCents: 610,
    description:
      "Fragrant dry-roasted whole cumin jeera seeds 500g for tempering dals, spice rubs, and aromatic rice dishes.",
  },
  {
    categoryId: "cat_beverages",
    categoryName: "Beverages",
    productId: "prod_tea_1kg",
    sku: "SKU-TEA-1KG",
    productName: "Assam Black Tea 1kg",
    currentPriceCents: 1150,
    description:
      "Strong malty CTC Assam black tea leaves 1kg catering pack brewed for doodh patti chai and hotel breakfast service.",
  },
  {
    categoryId: "cat_beverages",
    categoryName: "Beverages",
    productId: "prod_coffee_500g",
    sku: "SKU-COFF-500G",
    productName: "Roasted Coffee Beans 500g",
    currentPriceCents: 1700,
    description:
      "Medium-dark roasted whole arabica coffee beans 500g valve bag with chocolate notes for espresso machines and pour-over cafes.",
  },
  {
    categoryId: "cat_cold_chain",
    categoryName: "Cold Chain",
    productId: "prod_cooler_vaccine",
    sku: "SKU-COOL-VAC20",
    productName: "Insulated Vaccine Carrier 20L",
    currentPriceCents: 8900,
    description:
      "Medical-grade passive cold-storage cooler box with phase-change ice packs that keeps vaccines, insulin, and biologics refrigerated at 2C to 8C during transit.",
  },
  {
    categoryId: "cat_cold_chain",
    categoryName: "Cold Chain",
    productId: "prod_gelpack_400",
    sku: "SKU-ICE-400G",
    productName: "Reusable Cold Gel Pack 400g",
    currentPriceCents: 650,
    description:
      "Leak-proof thermal gel refrigerant brick 400g for keeping chilled medicines, dairy samples, and cold-chain cartons frozen during delivery.",
  },
];

export const COMPANY_B_PRODUCTS: readonly CatalogProductSeed[] = [
  {
    categoryId: "cat_cold_chain",
    categoryName: "Cold Chain",
    productId: "prod_cryo_box_12l",
    sku: "SKU-CRYO-12L",
    productName: "Portable Clinic Cold Box 12L",
    currentPriceCents: 6400,
    description:
      "Compact insulated medical chiller box 12L designed to store pediatric vaccines and temperature-sensitive clinic vials between 2C and 8C for up to 36 hours.",
  },
  {
    categoryId: "cat_grains",
    categoryName: "Grains",
    productId: "prod_sella_rice_10kg",
    sku: "SKU-SELLA-10KG",
    productName: "Parboiled Sella Rice 10kg",
    currentPriceCents: 2150,
    description:
      "Extra-long golden parboiled sella basmati rice 10kg commercial bag engineered for catering cauldrons without grain breakage.",
  },
  {
    categoryId: "cat_beverages",
    categoryName: "Beverages",
    productId: "prod_green_tea_500g",
    sku: "SKU-GTEA-500G",
    productName: "Peshawari Green Tea 500g",
    currentPriceCents: 890,
    description:
      "Loose-leaf cardamom-ready green tea kahwa blend 500g packed for hospitality lounges and herbal tea service.",
  },
];
