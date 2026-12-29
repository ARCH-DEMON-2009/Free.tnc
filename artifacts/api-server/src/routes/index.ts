import { Router, type IRouter } from "express";
import healthRouter from "./health";
import proxyRouter from "./proxy";
import botRouter from "./bot";
import mobileRouter from "./mobile";
import siteAccessRouter from "./site-access";
import verificationRouter from "./verification";
import adminMembershipRouter from "./admin-membership";
import referralRouter from "./referral";
import pushNotificationsRouter from "./push-notifications";

const router: IRouter = Router();

router.use(healthRouter);
router.use("/bot", botRouter);
router.use("/mobile", mobileRouter);
router.use(siteAccessRouter);
router.use(verificationRouter);
router.use(adminMembershipRouter);
router.use(referralRouter);
router.use(pushNotificationsRouter);
router.use(proxyRouter);

export default router;
