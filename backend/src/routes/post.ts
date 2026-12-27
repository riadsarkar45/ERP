import express from "express";
import multer from "multer";
import { createNewAudit } from "../controllers/audit/newAudit";
import { createNewStyleRequirement } from "../controllers/newStyleRequirements/createNewReq";
import { cuttingDataUpdate } from "../controllers/fabricCutting/fabricCuttingData";
import { createNewJob } from "../controllers/orders/newWorkOrder";
import { fileUpload } from "../controllers/uploads/uploadOrdersFile";
import { generateBill } from "../controllers/generateBill/generatebill";
import { responseTimeMonitor } from "../controllers/responseTime/responseTime";
import { authenticate, authorize } from "../middleware/Authenticate.middleware";
import { submitReconciliation } from "../controllers/newStyleRequirements/submitRecon";
import { deleteStyleData } from "../controllers/newStyleRequirements/editStyleRequirement";
import { userRole } from "../controllers/users/userRolePermission/userRole";
import { newProduction } from "../controllers/production/newProduction";
import { insertYarnPiData } from "../controllers/yarns/yarn.pi";
import { newYarnMovement } from "../controllers/yarns/yarn.movement";
import { factoryStockComparison } from "../helpers/uploadStyleReqData/upload.factory.stock.comparison";
import { addNewContractualJob } from "../controllers/contractualJob/addNewContractualJob";
import { addProcessTypes } from "../controllers/contractualJob/addProcessTypes";
import { newAssetItem } from "../controllers/fix-assets/new-asset.item";
import { yarnDyeDeliveries } from "../controllers/deliveries/yarn.dye.deliveries";
import { createGreyReceivedBatch } from "../controllers/deliveries/greyReceivedBatch";
import { savePettyCashReport } from "../controllers/pettyCash/savePettyCash";
import { getStyleCosting } from "../controllers/style-costing/styleCosting";
import { saveMonthlyExpenses } from "../controllers/monthly.expenses/monthly.expenses";
import { saveNeedleRecords } from "../controllers/nedlesRecord/needlesRecord";
import { saveRentalMachineSuppliers } from "../controllers/audit/rentalMachine/rentalmachine.supplier";

const router = express.Router();

const upload = multer({ dest: "uploads/" });

router.post("/upload", responseTimeMonitor, authenticate, upload.single("file"), fileUpload as any);

router.post("/create-job", responseTimeMonitor, authenticate, createNewJob)

router.post("/create-new-audit", responseTimeMonitor, createNewAudit)

router.post("/new-style-requirements", responseTimeMonitor, authenticate, authorize("styleRequirements", ["addJob"]), createNewStyleRequirement)

router.post("/cutting-production", responseTimeMonitor, cuttingDataUpdate)

router.post("/generate-bill", responseTimeMonitor, generateBill);

router.post("/submit-reconciliation/:jobNo", responseTimeMonitor, authenticate, authorize("styleRequirements", [
  "reconciliationSubmission"
]), submitReconciliation);

router.delete("/delete-style-data/:compId/:deleteType", responseTimeMonitor, authenticate, deleteStyleData);

router.post("/users/:userId/permissions", responseTimeMonitor, authenticate, authorize("userManagement", [
  "setUserPermission",
]), userRole)

router.post("/enter-production/:colorId", responseTimeMonitor, authenticate, newProduction)

router.post("/purchase-yarn-pi", responseTimeMonitor, authenticate, insertYarnPiData)

router.post("/yarn-purchase-data/challans", responseTimeMonitor, authenticate, newYarnMovement)

router.post(
  "/upload-for-balance-comparison",
  responseTimeMonitor,
  authenticate,
  upload.single("file"),
  factoryStockComparison as any
);

router.post("/add-contractual-job", responseTimeMonitor, authenticate, addNewContractualJob)

router.post("/add-process-types", responseTimeMonitor, authenticate, addProcessTypes)

router.post("/new-asset-items", responseTimeMonitor, authenticate, newAssetItem)

router.post("/yarn-dye-deliveries", authenticate, yarnDyeDeliveries);

router.post("/grey-received-batch", responseTimeMonitor, authenticate, createGreyReceivedBatch);

router.post("/save-petty-cash", responseTimeMonitor, authenticate, savePettyCashReport);

router.post("/save-style-costing", getStyleCosting);

router.post("/save-monthly-expenses", saveMonthlyExpenses)

router.post("/save-needle-records", saveNeedleRecords)

router.post("/save-rental-machine-supplier", authenticate, saveRentalMachineSuppliers)


export default router;