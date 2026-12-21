import express from "express";
import { updateAuditStatus } from "../controllers/audit/updateAuditStatus";
import { updateJobStatus } from "../controllers/jobs/updateJobStatus";
import { updateJobs } from "../controllers/deliveries/newDelivery";
import { updateStyleReq } from "../controllers/newStyleRequirements/updateStyleRequires/updateStyleReq";
import { reviseWorkOrderData, updateWorkOrder } from "../controllers/orders/update/updateWorkOrder";
import { authenticate, authorize } from "../middleware/Authenticate.middleware";
import { styleReconciliation } from "../controllers/newStyleRequirements/styleReconciliation";
import { responseTimeMonitor } from "../controllers/responseTime/responseTime";
import { requestForApproval, requestForDebitNoteApproval } from "../controllers/orders/requestForApproval";
import { editChallan } from "../controllers/movements/update.challan";
import { editStyleRequirement } from "../controllers/newStyleRequirements/editStyleRequirement";
import { userActiveInActive } from "../controllers/users/allUser";
import { approveDebitNote } from "../controllers/debit-note/debitNotes";
import { verifyChallanQty } from "../controllers/movements/verify.challan.qty";
import { saveProfitLoss } from "../controllers/profit.loss/profit.loss";

const updateRouters = express.Router();

updateRouters.patch("/update-order", responseTimeMonitor, authenticate, authorize("workOrders", ["workOrderDeliveries"]), updateJobs);

updateRouters.patch("/update-audit/:auditId/:status", responseTimeMonitor, authenticate, updateAuditStatus);

updateRouters.patch("/job-status/:status/:jobId", responseTimeMonitor, authenticate, updateJobStatus);

updateRouters.patch("/update-style-req/:jobId", responseTimeMonitor, authenticate, updateStyleReq);

updateRouters.get("/update-work-order/:workOrderId/:orderType", responseTimeMonitor, authenticate, updateWorkOrder);

updateRouters.patch("/styles/:jobNo/reconciliation", responseTimeMonitor, authenticate, authorize("styleRequirements", [
  "reconciliationSubmission"
]), styleReconciliation);

updateRouters.patch("/request-for-approval/:requestType/:workOrderId/:requestToId", responseTimeMonitor, authenticate, requestForApproval);

updateRouters.patch(
  "/request-for-debit-note-approval/:requestType/:debitNoteId/:requestToId",
  responseTimeMonitor,
  authenticate,
  requestForDebitNoteApproval
);
updateRouters.patch("/edit-challan", responseTimeMonitor, authenticate, editChallan);

updateRouters.put("/edit-style-requirement", responseTimeMonitor, authenticate, authorize("styleRequirements", [
  "infoEdit"
]), editStyleRequirement)

updateRouters.patch("/update-user-activity/:userId/:status", responseTimeMonitor, authenticate, userActiveInActive)

updateRouters.put("/approve-debit-note/:debitNoteId", responseTimeMonitor, authenticate, approveDebitNote)

updateRouters.patch(
  "/movement/update/in-transit", responseTimeMonitor, authenticate, authorize("factoryChallanVerificationQcReceive", [
    "verifyChallanQty"
  ]),
  verifyChallanQty
);

updateRouters.patch(
   "/revise-work-order/:orderType/:workOrderId", authenticate,
    reviseWorkOrderData
)

updateRouters.put("/profit-loss", authenticate, saveProfitLoss);

export default updateRouters;