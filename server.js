require("dotenv").config();
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const prerender = require("prerender-node");
const path = require("path");
const dns = require("dns");
dns.setServers(["1.1.1.1", "8.8.8.8"]);

const app = express();
// ✅ MB20 HTTP requests allow பண்ணு
// app.use((req, res, next) => {
//   res.setHeader('Access-Control-Allow-Origin', '*');
//   next();
// });
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));
// ✅ Trust Render proxy
app.set('trust proxy', true);

/* --------------------------------------------------
   MIDDLEWARES
-------------------------------------------------- */

// Parse JSON + Form Data
// app.use(express.json({ limit: '50mb' }));
// app.use(express.urlencoded({ limit: '50mb', extended: true }));
// Static Uploads Folder (Important for partner documents)
app.use("/uploads", express.static(path.join(__dirname, "uploads")));

const allowedOrigins = [
  "https://radnus.in",
  "https://www.radnus.in",
  "https://radnus-frontend-3xb7.vercel.app",
  "http://localhost:5173",
  "http://localhost:5174"
];

// Vercel preview URLs of this project only (radnus-frontend-3xb7-xxxx.vercel.app)
const previewPattern = /^https:\/\/radnus-frontend-3xb7-[a-z0-9-]+\.vercel\.app$/;

// CORS Middleware
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin) || previewPattern.test(origin)) {
        return callback(null, true);
      }
      return callback(new Error("Not allowed by CORS"));
    },
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);

// const helmet = require("helmet");
// const mongoSanitize = require("express-mongo-sanitize");

// app.use(helmet());           // XSS, clickjacking, MIME sniff block
// app.use(mongoSanitize());

// SEO Prerender
app.use(prerender.set("prerenderToken", "N7ycVhRZGIhFLwN5sPFp"));
app.use(require("./middleware/softActor"));
app.use(require("./middleware/auditWrites"));
/* --------------------------------------------------
   ROUTES IMPORT
-------------------------------------------------- */

// CPMS Modules
const partnerRoutes = require("./routes/partnerRoutes");
const leadRoutes = require("./routes/leadRoutes");
const paymentRoutes = require("./routes/paymentRoutes");

// HR / Training Modules
const hrAuthRoutes = require("./routes/hrAuth");
const hrApplyRoutes = require("./routes/hrApply");
const applicantRoutes = require("./routes/applicants");
const adminAuthRoutes = require("./routes/adminAuth");
const hrApplicationsRoutes = require("./routes/hrApplications");
const hrPendingRoutes = require("./routes/hrPendingRoutes");
const hrRejectedRoutes = require("./routes/hrRejectedRoutes");

const kpiTemplateRoutes = require('./routes/kpiTemplateRoutes');

const shopOwnerRoutes = require("./routes/shopownerRoutes");
const technicianRoutes = require("./routes/technicianRoutes");

const kpiAssignmentRoutes = require('./routes/kpiAssignmentRoutes');
const selfAssessmentRoutes = require('./routes/selfAssessmentRoutes');
const performanceReviewRoutes = require('./routes/performanceReviewRoutes');
const dailyLogRoutes = require('./routes/dailyLogRoutes');
const attendanceRoutes = require("./routes/attendance");
const jobRoutes = require("./routes/jobRoutes");
const okrDashboard = require('./routes/okrdashboardRoutes');
const gradeRoutes = require("./routes/gradeRoutes");
const okrRoutes = require('./routes/okr');
const FeedbackCycle = require('./routes/FeedbackCycle');
const variablePayRoutes = require("./routes/variablePay");
const feedbackSubmission = require("./routes/feedbacksubmission");

const feedbackTaskRoutes = require("./routes/feedbackTask.routes");
const feedbackNominationRoutes = require("./routes/FeedbackNomination");
const employeeAwardRoutes = require("./routes/employeeAwards");
const esopRoutes = require("./routes/esop");
const impactBonusRoutes = require("./routes/impactBonus");
const deptRoutes = require("./routes/departmentRoutes");
const engagementRoutes = require("./routes/engagementRoutes");
const wellnessRoutes = require('./routes/wellnessRoutes');
const clubRoutes = require("./routes/clubsRoutes");
const leadershipRoutes = require("./routes/leadership.routes");
const retentionRoutes = require("./routes/retention.routes");
const alumniRoutes = require("./routes/alumniRoutes");
const trainingRoutes = require("./routes/trainingrcaRoutes");
const appraisalRoutes = require("./routes/appraisalRoutes");
const policyRoutes = require("./routes/policyRoutes");
const sopRoutes = require("./routes/sopRoutes");
const policyQuizRoutes = require("./routes/policyQuizRoutes");
const programRoutes = require("./routes/programRoutes");
const dgsRoutes = require("./routes/departmentGradeSalary");
const announcementsRouter = require('./routes/announcements');
const employeeAuth = require("./routes/employeeAuth");
const jobsPublicRoutes = require("./routes/Jobspublic");
const posterRoutes = require("./routes/Posterroutes");
const excelExportDailyLog = require("./routes/excelExportDailylog");
const kpiMonthlyVersionsRouter = require('./routes/kpiMonthlyVersions');
const hrTicketsRoutes = require('./routes/hrTicketsRoutes');
const employeeTicketsRoutes = require('./routes/employeeTicketsRoutes');
const productRoutes = require("./routes/productRoutes");
const walkinRoutes = require("./routes/walkinApplicants");

const employeeFeedbackRoutes = require('./routes/employeeFeedbackRoutes')
const hrFeedbackRoutes = require('./routes/hrFeedbackRoutes');
const loanProcessRoutes = require('./routes/loanprocessRoutes')
/* --------------------------------------------------
   REGISTER ROUTES
-------------------------------------------------- */
app.use("/api/hr/last-actions", require("./routes/hrLastActionRoutes"));
app.use("/api/complaints", require("./routes/complaintRoutes"));
app.use("/api/export-excel", excelExportDailyLog);
app.use('/api/kpi-monthly-versions', kpiMonthlyVersionsRouter);
app.use("/api/partners", partnerRoutes);
app.use("/api/life-growth", require("./routes/Lifegrowthroutes"));
app.use("/api/payments", paymentRoutes);
app.use("/api/employee", employeeAuth);
app.use("/api", employeeAuth);
app.use('/api', require('./routes/esslhrRoutes'));
app.use("/api/hr/machine-staff", require("./routes/machineStaffRoutes"));
// app.use("/api/shifts", require("./routes/shifts"));
// Public job board API (no auth required)
app.use("/api/connect", jobsPublicRoutes);

// Poster management (admin)
app.use("/api/posters", posterRoutes);
// Lead Correct Route (only one)
app.use("/api/lead", leadRoutes);
app.use("/api/notifications", require("./routes/NotificationRoutes"));
app.use("/api/jobs", jobRoutes);
app.use('/api/okr-dashboard', okrDashboard);
app.use("/api/grade-master", gradeRoutes);
app.use("/api/assign-grade", require("./routes/assignGrade"));
app.use('/api/okr', okrRoutes);
app.use('/api/feedback-cycles', FeedbackCycle);
app.use("/api/variable-pay", variablePayRoutes);
app.use("/api/feedback-submissions", feedbackSubmission);
app.use("/api/feedback-nominations", feedbackNominationRoutes);
app.use("/api/employee-awards", employeeAwardRoutes);
app.use("/api/award-definitions", require("./routes/awardDefinitions"));
app.use("/api/award-results", require("./routes/awardResults"));
app.use("/api/rewards", require("./routes/rewards"));
app.use("/api/award-workflow", require("./routes/awardWorkflow"));
app.use("/api/my-awards", require("./routes/myAwards"));
app.use("/api/recognition-config", require("./routes/recognitionConfig"));
app.use("/api/feedback-tasks", feedbackTaskRoutes);
app.use("/api/esop", esopRoutes);
app.use("/api/impact-bonus", impactBonusRoutes);
app.use("/api/departments", deptRoutes);
app.use("/api/work-mode", require("./routes/workModeRoutes"));
app.use("/api/work", require("./routes/workTaskRoutes"));
app.use("/api/engagement", engagementRoutes);
app.use("/api/clubs", clubRoutes);
app.use("/api/leadership", leadershipRoutes);
app.use("/api/retention", retentionRoutes);
app.use("/api", alumniRoutes);
app.use("/api", trainingRoutes);
app.use("/api/programs", programRoutes);
app.use("/api/dept-grade-salary", dgsRoutes);
app.use("/api/employee", employeeTicketsRoutes);
app.use("/api/employee", employeeFeedbackRoutes);
app.use("/api/hr", hrFeedbackRoutes);
app.use("/api/hr/walkin", walkinRoutes);

// HR Modules
app.use("/api/hr", hrAuthRoutes);
app.use("/api/hr", hrApplyRoutes);
app.use("/api/hr", hrApplicationsRoutes);
app.use("/api/hr", hrPendingRoutes);
app.use("/api/hr", employeeAuth);
app.use("/api/hr/activation", require("./routes/hrActivationRoutes"));
app.use("/api/admin/hr-staff", require("./routes/adminHrStaffRoutes"));
app.use("/api/admin/hr-activity", require("./routes/adminHrActivityRoutes"));

app.use("/api/admin/telecaller-report", require("./routes/adminTelecallerReportRoutes"));
app.use("/api/team-telecaller-report", require("./routes/teamTelecallerReportRoutes"));
app.use("/api/admin", require("./routes/adminPendingRoutes"));
app.use('/api/wellness', wellnessRoutes);
app.use('/api/wellnesshr', require('./routes/wellnesshr'));
app.use('/api/wellnessemployee', require('./routes/wellnessemployee'));
app.use('/api/employee-auth', require('./routes/employeeAuth'));
app.use("/api/appraisals", appraisalRoutes);
app.use("/api/incentive-plans", require("./routes/incentivePlans"));
app.use("/api/incentive-assignments", require("./routes/incentiveAssignments"));
app.use("/api/incentive-results", require("./routes/incentiveResults"));
app.use("/api/policies", policyRoutes);
app.use("/api/sops", sopRoutes);
// app.use("/api/hr-induction", require("./routes/hrinductionRoutes"));
app.use("/api/hr-induction", require("./routes/hrinductionroutes"));
app.use("/api/policy-quiz", policyQuizRoutes);
app.use('/api/announcements', announcementsRouter);
app.use("/api/department-scoreboard", require("./routes/departmentScoreboardRoutes"));
app.use("/api/payroll", require("./routes/payrollRoutes"));
app.use("/api/salary-statement", require("./routes/salaryStatementRoutes"));
app.use('/api/hr', hrTicketsRoutes);
app.use("/api/advance", require("./routes/advanceRoutes"));
app.use("/api/products", productRoutes);
app.use("/api/loan-process", loanProcessRoutes);
app.use("/api/loan-followup", require("./routes/loanFollowupRoutes"));
app.use("/api/admin-loan-process", require("./routes/adminLoanProcessRoutes"));
app.use("/api/admin-loan-analytics", require("./routes/adminLoanAnalyticsRoutes"));
app.use("/api/admission", require("./routes/admissionRoutes"));
app.use("/api/admin-admission", require("./routes/adminAdmissionRoutes"));
app.use("/api/distributor", require("./routes/distributorRoutes"));
app.use("/api/admin-distributor", require("./routes/adminDistributorRoutes"));
app.use("/api/sales", require("./routes/salesRoutes"));
app.use("/api/admin-sales", require("./routes/adminSalesRoutes"));
app.use("/api/admin-dashboard", require("./routes/adminDashboardRoutes"));
app.use("/api/admin-hr-dashboard", require("./routes/adminHrDashboardRoutes"));

// Applicants & Admin
app.use("/api/applicants", applicantRoutes);
app.use("/api/admin", adminAuthRoutes);
app.use("/api/courses", require("./routes/courseRoutes"));
app.use("/api/updates", require("./routes/updateRoutes"));
app.use("/api/hr", hrRejectedRoutes);
app.use('/api/kpi-templates', kpiTemplateRoutes);
app.use('/api/kpi-assignments', kpiAssignmentRoutes);
app.use('/api/kpi-leader', require('./routes/kpiLeaderRoutes'));
app.use('/api/tl-incentive', require('./routes/tlIncentiveRoutes'));
app.use('/api/self-assessment', selfAssessmentRoutes);
app.use('/api/performance-reviews', performanceReviewRoutes);
app.use('/api/kpi-classification', require('./routes/kpiClassification'));
app.use('/api/pip', require('./routes/pipRoutes'));
app.use('/api/achievers', require('./routes/achieversRoutes'));
app.use('/api/module-alerts', require('./routes/moduleAlertRoutes'));
app.use('/api/daily-logs', dailyLogRoutes);
app.use("/api/hr/settings", require("./routes/hrSettingsRoutes"));
app.use("/api", require("./routes/hrSettingsRoutes"));
app.use("/api/leave-types", require("./routes/hrSettingsRoutes"));
app.use("/api/leave-requests", require("./routes/leaveRoutes"));

app.use("/api", attendanceRoutes);
app.use("/", require("./routes/esslRoutes"));
app.use("/api/shop-owner", shopOwnerRoutes);
app.use("/api/technician", technicianRoutes);
app.use("/api/internship", require("./routes/internshipApply"));
app.use("/api/internship", require("./routes/internshipAdmin"));

/* --------------------------------------------------
   HEALTH CHECK
-------------------------------------------------- */
app.get("/", (req, res) => {
  res.send("Backend running fine!");
});

/* --------------------------------------------------
   MONGODB CONNECTION
-------------------------------------------------- */

mongoose
  .connect(process.env.MONGO_URI, {
    useNewUrlParser: true,
    useUnifiedTopology: true,
  })
  .then(() => console.log("✅ MongoDB connected successfully"))
  .catch((err) => console.error("❌ MongoDB connection error:", err));

/* --------------------------------------------------
   START SERVER
-------------------------------------------------- */

app.use((err, req, res, next) => {
  console.error("Unhandled error:", err);
  res.status(500).json({ success: false, message: err.message || "Server error" });
});

const PORT = process.env.PORT || 5000;

app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
  require("./jobs/workJobs").start();
  require("./jobs/tlIncentiveJob").start();
  require("./jobs/pipJob").start();
  require("./jobs/achieversJob").start();
  require("./jobs/complaintJobs").start();
});