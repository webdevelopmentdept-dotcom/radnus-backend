const mongoose = require("mongoose");

const docSchema = {
  url: { type: String, default: "" },
  uploadedAt: { type: Date, default: null },
};

const schema = new mongoose.Schema(
  {
    applicationNo: { type: String, unique: true, sparse: true }, // RAD-DST-2026-0001
    enrollmentDate: { type: Date, default: Date.now },

    // Enrolled by (employee)
    staffId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", required: true },
    staffName: { type: String, required: true },

    customerName: { type: String, required: true, trim: true },
    contactNo: { type: String, required: true, trim: true },
    email: { type: String, default: "", trim: true, lowercase: true },
    shopName: { type: String, required: true, trim: true },
    address: { type: String, required: true, trim: true },
    district: { type: String, required: true, trim: true },
    state: { type: String, default: "Tamil Nadu", trim: true },
    pincode: { type: String, required: true, trim: true },
    aadhaarNo: { type: String, required: true, trim: true },

    documents: {
      photo: docSchema,
      aadhaar: docSchema,
    },
  },
  { timestamps: true }
);

schema.index({ staffId: 1 });
schema.index({ enrollmentDate: -1 });
schema.index({ contactNo: 1 });
schema.index({ aadhaarNo: 1 });

module.exports = mongoose.model("DistributorEnrollment", schema);