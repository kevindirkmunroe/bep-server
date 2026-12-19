import express from "express";
const session = require("express-session");
import googleSheetsRouter from "./routes/googleSheets";

import cors from "cors";
import {
    cloneUserEvent,
    createUserEvent,
    deleteUserEvent,
    getUserEvents,
    updateUserEvent,
    importUserEventFromFacebook,
    importUserEventFromEventbrite,
    getS3UploadUrl,
    setCalendarVisibility,
} from "./controllers/eventsController";

import {
    checkUserLoggedIn,
    createUser,
    forgotPassword,
    getUser,
    getUserByEmail,
    loginUser,
    logoutUser,
    changeUserPassword,
    validateUser,
    requestInvite,
    approveInviteRequest
} from "./controllers/usersController";

import {
    getPublishedEvent,
    getPublishedEventPlatforms,
    updatePublishedEventStatus,
    updatePublishedEvent,
    getEventURLFromTrackingCode,
    getEventClickCount
} from "./controllers/publishedEventsController";

import {
    checkout,
    verifyPayment
} from "./controllers/stripePaymentsController";

import {
    mockCheckout,
    mockVerifyPayment
} from "./controllers/mockStripePaymentsController";

import {
    mapZipToCity,
    mapZipToRegion
} from "./controllers/mappingController";

import {
    loginLimiter,
    promoteLimiter,
    registerLimiter
} from "./limiters";

import {
    requireAuth
} from "./auth";

import pool from "./db";

import {
    createOrder,
    createOrdersBulk,
    getOrderForEvent,
    updateOrder
} from "./controllers/ordersController";

import {
    fulfillProOrder,
    getInviteRequests,
    getPlatformClicks,
    getProOrders,
    updateFulfillmentLog,
    getEventClicksTop10,
    getDailyClicks, getProOrdersCount, getEventClicksSummaryStats
} from "./controllers/adminController";
import {
    createUserEventsBulk,
    deleteEventsBulkList,
    getUserEventsBulkList
} from "./controllers/bulkEventsController";
import {checkpointer} from "./workflows/pro/graph";
import {
    handleProUserAction,
    pollProTasks,
    startProEventRuns
} from "./controllers/proWorkflowController";
import {
    getFavorites,
    saveFavorites
} from "./controllers/favoritesController";

const app = express();

const allowedOrigins = [
    "http://localhost:4150",
    "http://localhost:4151",
    "http://localhost:5173",
    "https://localbuzz-events-feed.onrender.com",
    "http://localhost:3000",
    "https://calendar.airhorn.events",
    "https://airhorn-calendar.onrender.com",
    process.env.FRONTEND_URL,
    "https://bep-ui.onrender.com",
    "https://app.airhorn.events"
];

app.use(cors({
    origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes(origin)) {
            callback(null, true);
        } else {
            callback(new Error(`CORS blocked origin: ${origin}`));
        }
    },
    credentials: true
}));
app.use(express.json());

const isProd = process.env.NODE_ENV === "production";

app.set("trust proxy", isProd ? 1 : 0);

app.use(
    session({
        secret: process.env.SESSION_SECRET!,
        resave: false,
        saveUninitialized: false,

        cookie: {
            httpOnly: true,
            secure: isProd,
            sameSite: isProd ? "none" : "lax",
            maxAge: 7 * 24 * 60 * 60 * 1000
        }
    })
);

// Initialize PostgresSaver checkpoints on startup
checkpointer.setup();

app.get("/users/me", checkUserLoggedIn);
app.post("/users/logout", logoutUser);

app.get(`/events/public/:eventId`, async (req, res) => {

    const {eventId} = req.params;

    const result = await pool.query(`
            SELECT *
            FROM events
            WHERE event_id = $1
            AND hidden_from_calendar = FALSE`, [eventId]);
    res.json({ data: result.rows[0] });
    }
);

// Endpoint for localbuzz-events-feed
app.get("/events/public", async (req, res) => {
    const result = await pool.query(`
        SELECT *
        FROM (
                 SELECT DISTINCT ON (
                     e.title,
                     e.location_name,
                     e.start_datetime
                     )
                     e.event_id,
                     e.title,
                     e.description,
                     to_char(e.start_datetime, 'YYYY-MM-DD HH24:MI:SS') AS start_datetime,
                     e.location_name,
                     e.address,
                     e.category,
                     e.price,
                     e.image,
                     e.website,
                     pe.tracking_code AS tracking_code
                 FROM events e
                LEFT JOIN published_events pe
                 ON pe.event_id = e.event_id
                     AND pe.platform = 'airhorn_calendar'
                 WHERE e.start_datetime >= NOW() - INTERVAL '12 hours'
                   AND e.deleted_at IS NULL
                   AND e.hidden_from_calendar = FALSE
                   AND EXISTS (
                     SELECT 1
                     FROM promote_orders o
                     WHERE o.event_id = e.event_id
                   AND o.payment_completed_at IS NOT NULL
                     )
                 ORDER BY
                     e.title,
                     e.location_name,
                     e.start_datetime,
                     e.event_id
             ) AS unique_events
        ORDER BY start_datetime DESC;
  `);

    res.json({ data: result.rows });
});

// Rate limiters
if (process.env.NODE_ENV !== "development") {
    app.use("/users/register", registerLimiter);
    app.use("/users/login", loginLimiter);
    app.use("/events/:eventId/platforms/:platform", promoteLimiter);
}

// API
app.get("/users/validate", validateUser);
app.post("/users/invite", requestInvite);
app.post("/users/approve", approveInviteRequest);
app.post("/users/login", loginUser);
app.post("/users/logout", logoutUser);
app.post("/users/forgotpassword", forgotPassword);
app.post("/users/changepassword", changeUserPassword);
app.post("/users/register", createUser);
app.get("/users", requireAuth, getUserByEmail);
app.get("/users/:userId", requireAuth, getUser);

app.post("/users/:userId/events/bulk", requireAuth, createUserEventsBulk);
app.get("/users/:userId/events/bulk", requireAuth, getUserEventsBulkList);
app.delete("/users/:userId/events/bulk/:bulkInsertId", requireAuth, deleteEventsBulkList);

app.get("/users/:userId/favorites", requireAuth, getFavorites);
app.put("/users/:userId/favorites", requireAuth, saveFavorites);

app.post("/users/:userId/events", requireAuth, createUserEvent);
app.get("/users/:userId/events", requireAuth, getUserEvents);
app.post("/events/:eventId/clone", requireAuth, cloneUserEvent);
app.put("/events/:eventId", requireAuth, updateUserEvent);
app.delete("/events/:eventId", requireAuth, deleteUserEvent);
app.post("/events/import/facebook", requireAuth, importUserEventFromFacebook);
app.get("/events/import/eventbrite", requireAuth, importUserEventFromEventbrite);

app.patch("/events/:eventId", requireAuth, updatePublishedEventStatus);
app.patch("/events/:eventId/platforms/:platform", requireAuth, updatePublishedEvent);
app.get("/events/:eventId/platforms/:platform", requireAuth, getPublishedEvent);
app.get("/events/:eventId", requireAuth, getPublishedEventPlatforms);
app.post("/events/upload-url", requireAuth, getS3UploadUrl);
app.patch("/events/:eventId/calendar-visibility", requireAuth, setCalendarVisibility);

app.get("/r/:trackingCode", getEventURLFromTrackingCode);
app.get("/r/:trackingCode/count", getEventClickCount);


app.post("/orders", requireAuth, createOrder);
app.post("/orders/bulk", requireAuth, createOrdersBulk);
app.put("/orders/:orderId", requireAuth, updateOrder);
app.get("/orders/:eventId", requireAuth, getOrderForEvent);
if(process.env.APP_MODE_BETA === 'true'){
    app.post("/payments/stripe/checkout", requireAuth, mockCheckout);
    app.post("/payments/stripe/verify-payment", requireAuth, mockVerifyPayment);
}else{
    app.post("/payments/stripe/checkout", requireAuth, checkout);
    app.post("/payments/stripe/verify-payment", requireAuth, verifyPayment);
}

app.get("/admin/analytics/platform-clicks/:user_id", requireAuth, getPlatformClicks);
app.get("/admin/analytics/platform-clicks", requireAuth, getPlatformClicks);
app.get("/admin/analytics/event-clicks/:user_id", requireAuth, getEventClicksTop10);
app.get("/admin/analytics/event-clicks", requireAuth, getEventClicksTop10);
app.get("/admin/analytics/event-clicks-summary/:user_id", requireAuth, getEventClicksSummaryStats);
app.get("/admin/analytics/event-clicks-summary", requireAuth, getEventClicksSummaryStats);
app.get("/admin/analytics/daily-clicks", requireAuth, getDailyClicks)
app.get("/admin/invite-requests", requireAuth, getInviteRequests);
app.get("/admin/pro-orders", requireAuth, getProOrders);
app.get("/admin/pro-orders/count", requireAuth, getProOrdersCount);
app.put("/admin/fulfill-order", requireAuth, fulfillProOrder);
app.put("/admin/update-fulfillment-log", requireAuth, updateFulfillmentLog);

app.get("/mapRegion", mapZipToRegion);
app.get("/mapCity", mapZipToCity);

app.post("/pro/runs/start", startProEventRuns);
app.get("/pro/browser-tasks/poll", pollProTasks);
app.post("/pro/browser-tasks/:id/action", handleProUserAction);


app.use("/api/google", googleSheetsRouter);
export default app;
