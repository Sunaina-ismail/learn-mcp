# Step 21 Live Client Evaluation Results (`evals/results.md`)

- **Production Server:** `https://learn-mcp-step-21.sunaina-capstone.workers.dev/mcp`
- **Clients Tested:** **claude.ai** (`claude.png` – `claude-8.png`) and **ChatGPT** (`chatgpt.png` – `chatgpt-8.png`)
- **Account / Tenant:** `Sunaina Ismail's Company` (`sunaina-ismail-hvep3b`, role: `owner`)
- **Date:** `2026-12-09`
- **Coverage:** **25 / 25 PASS** (across live `claude.ai` & `ChatGPT` runs + `16` distinct SHA-256 verified screenshots)

| ID | Expected Tool | Expected Widget | Live Verification & Observed Evidence | Result |
| --- | --- | --- | --- | --- |
| P01 | `list_stock` | `StockTable` | Rendered all 6 SKUs (`3` low stock, `133` units) in `claude-2.png` & `chatgpt-2.png` | PASS |
| P02 | `open_reorder_form` | `ReorderForm` | Rendered supplier selector & live order total in `claude-3.png` & `chatgpt-3.png` | PASS |
| P03 | `get_inventory_dashboard` | `InventoryDashboard` | Rendered `$1,030.70` valuation, `6` SKUs, `3` alerts, `1` pending PO in `claude.png` & `chatgpt.png` | PASS |
| P04 | `list_stock` | `StockTable` | Highlighted Tea, Oil, and Rice below reorder point with shortfalls in `claude-2.png` & `chatgpt-2.png` | PASS |
| P05 | `get_purchase_order` | `PurchaseOrderCard` | Opened `po_60ca0544497a` (`$570.00`) in `claude-5.png` & `chatgpt-4.png` | PASS |
| P06 | `list_suppliers` | `null` | Returned Highland (`Net-30`, `5d`), Indus (`Net-15`, `3d`), Mezan (`Net-15`, `2d`) in Prompt C (`claude-7.png` context & ChatGPT Prompt C) | PASS |
| P07 | `record_stock_movement` | `null` | Recorded `-2` Sunflower Oil walk-in sales (`mov_041f0c807519` `38->36` in `chatgpt-5.png`; `mov_759d95cf3fba` `36->34` in `claude-6.png`) | PASS |
| P08 | `record_stock_movement` | `null` | Blocked `-999` Sunflower Oil (`Insufficient stock for SKU-OIL-1L: current on-hand is 34`) in Claude & ChatGPT | PASS |
| P09 | `add_to_po_draft` | `null` | Persisted `15` + `15` = `30` tins of Pure Desi Ghee 2kg across ChatGPT & Claude in shared company DO (`chatgpt-6.png`, `claude-6.png`) | PASS |
| P10 | `get_po_draft` | `null` | Inspected saved Ghee draft (`$555.00`) and verified `null` after `clear_po_draft` (`claude-6.png`, `chatgpt-7.png`) | PASS |
| P11 | `submit_po_draft` | `PurchaseOrderCard` | Submitted `30` tins Ghee draft as `po_8344d3d628c1` (`$555.00`, `pending_approval`) in Claude | PASS |
| P12 | `clear_po_draft` | `null` | Added 5 bags Sugar test draft, gated behind confirmation, and cleared to `null` in ChatGPT (`chatgpt-7.png`) | PASS |
| P13 | `list_purchase_orders` | `null` | Listed both `po_8344d3d628c1` (`$555`) and `po_demo_1001` (`$570`) in `pending_approval` | PASS |
| P14 | `approve_purchase_order` | `PurchaseOrderCard` | Rendered sealed confirmation gate (`claude-4.png`); approved `po_60ca0544497a` in ChatGPT after explicit confirmation | PASS |
| P15 | `reject_purchase_order` | `PurchaseOrderCard` | Rendered sealed `REJECT po_demo_1001` confirmation, rejected `po_demo_1001`, showed `Rejected` card (`claude-7.png`, `chatgpt-7.png`) | PASS |
| P16 | `receive_po_delivery` | `PurchaseOrderCard` | Received 60 bags of Rice into stock (`13->73`, `Low Stock 3->1`) and rendered `Received` card (`claude-5.png`, `chatgpt-4.png`) | PASS |
| P17 | `search_supplier_policy` | `null` | Cited `returns-and-damage.md:3` (100% credit note within 48h with timestamped photos) in `chatgpt-5.png` & `claude-6.png` | PASS |
| P18 | `search_supplier_policy` | `null` | Abstained cleanly on cryptocurrency refunds (`0.4949 < 0.55` threshold) in `chatgpt-6.png` & `claude-6.png` | PASS |
| P19 | `bulk_import_inventory` | `null` | Enqueued valid 7-column CSV rows via `INVENTORY_IMPORTS_QUEUE`: `imp_66daf8b4cdb84f` (`SKU-YOGURT-500G`, `claude-8.png`) & `imp_33a4f31081b64f` (`SKU-BUTTER-200G`, `chatgpt-8.png`) | PASS |
| P20 | `get_import_status` | `null` | Returned live queue job status (`queued`, `1` row, `0` failed) for `imp_66daf8b4cdb84f` & `imp_33a4f31081b64f` (`claude-8.png`, `chatgpt-8.png`) | PASS |
| P21 | `create_supplier` | `null` | Created `Karakoram Dairy Co` (`sup_769da7c4aae0`, `Net-15`, lead time `3d`) in Claude (`claude-8.png`) & resolved it in ChatGPT (`chatgpt-8.png`) | PASS |
| P22 | `create_product` | `null` | Created `SKU-MILK-1L` (`prod_f0aa75c9041d`, opening stock `25`, `$1.50`) under `sup_769da7c4aae0` (`claude-8.png`) | PASS |
| P23 | `get_company_settings` | `null` | Verified currency `USD`, fiscal start `January`, and initial threshold `$500` -> updated `$750` across clients (`chatgpt-8.png`) | PASS |
| P24 | `update_company_settings` | `null` | Updated PO approval threshold from `$500` to `$750` in Claude (`claude-8.png`) & verified in ChatGPT (`chatgpt-8.png`) | PASS |
| P25 | `list_audit_logs` (+ `list_my_companies`) | `null` | Returned chronological `Allowed` / `Denied` audit entries (`reject_purchase_order` confirmation gate + execution) & active `owner` membership for `sunaina-ismail-hvep3b` (`claude-8.png`) | PASS |
