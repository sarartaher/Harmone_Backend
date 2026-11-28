import express from "express";
import { ObjectId } from "mongodb";
import cors from "cors";
import dotenv from "dotenv";
import multer from "multer";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";

import { requireAuth, requireOwnership } from "./auth-middleware.js";

import {
  db,
  eventCollection,
  joinedEventsCollection,
  userCollection,
  uploadsBucket,
} from "./db.js";

dotenv.config();

const PORT = process.env.PORT || 8800;

const BASE_URL = process.env.BACKEND_URL || `http://localhost:${PORT}`;

// Thumbnails are stored as paths like /uploads/<id>. Turn them into absolute
// URLs so images work on every page, including the account pages.
function withImageUrl(event) {
  if (!event.thumbnail) return event;

  return {
    ...event,
    thumbnail: event.thumbnail.startsWith("http")
      ? event.thumbnail
      : `${BASE_URL}${event.thumbnail}`,
  };
}

// Older events have no status field. Treat past events as "past" and the rest
// as "published" until an owner explicitly changes them.
function withStatus(event) {
  if (event.status) return event;

  const isPast = new Date(event.eventDate).getTime() < Date.now();
  return { ...event, status: isPast ? "past" : "published" };
}

const app = express();

app.use(express.json());

// CORS configuration
//
// FRONTEND_URL is the source of truth: set it to the deployed frontend's
// origin in Vercel (and to http://localhost:3000 for local dev). Several
// origins can be supplied as a comma-separated list. The production URL and
// localhost are kept as fallbacks so a missing env var doesn't break the site.
const frontendOrigins = (process.env.FRONTEND_URL || "")
  .split(",")
  .map((origin) => origin.trim().replace(/\/+$/, ""))
  .filter(Boolean);

const allowedOrigins = [
  ...frontendOrigins,
  "https://harmoine.vercel.app",
  "http://localhost:3000",
  "http://localhost:3100",
];

app.use(
  cors({
    origin: function (origin, callback) {
      // Allow requests without an origin (server-to-server calls)
      if (!origin) {
        return callback(null, true);
      }

      // Explicitly allowed origins (FRONTEND_URL, production, local dev)
      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      }

      // Allow Vercel preview/branch deployments. Their hostnames include the
      // project name and branch, so match any *.vercel.app preview.
      if (/^https:\/\/[a-z0-9-]+\.vercel\.app$/.test(origin)) {
        return callback(null, true);
      }

      console.log("Blocked origin:", origin);
      callback(null, false);
    },
    credentials: true,
  }),
);

// File upload configuration

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const uploadsDir = path.join(__dirname, "uploads");

if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

app.use("/uploads", express.static(uploadsDir));

// Keep the uploaded image in memory, then save it to MongoDB. Writing to
// `uploads/` would fail on Vercel because that filesystem is read-only.
const storage = multer.memoryStorage();

async function saveUpload(file) {
  const stream = uploadsBucket.openUploadStream(file.originalname, {
    metadata: { contentType: file.mimetype },
  });

  await new Promise((resolve, reject) => {
    stream.on("error", reject);
    stream.on("finish", resolve);
    stream.end(file.buffer);
  });

  return `/uploads/${stream.id.toHexString()}`;
}

// New uploads are served from GridFS. The static middleware above still
// serves images that were saved to disk before this change.
app.get("/uploads/:id", async (req, res) => {
  let id;

  try {
    id = new ObjectId(req.params.id);
  } catch {
    return res.status(404).send({ message: "Image not found" });
  }

  try {
    const file = await uploadsBucket.find({ _id: id }).next();

    if (!file) {
      return res.status(404).send({ message: "Image not found" });
    }

    res.set(
      "Content-Type",
      file.metadata?.contentType || file.contentType || "application/octet-stream",
    );
    uploadsBucket.openDownloadStream(id).pipe(res);
  } catch (error) {
    console.log("Error serving image:", error);

    if (!res.headersSent) {
      res.status(500).send({ message: "Failed to load image" });
    }
  }
});

const upload = multer({
  storage: storage,
  limits: {
    fileSize: 5 * 1024 * 1024,
  },
  fileFilter: function (req, file, cb) {
    if (file.mimetype.startsWith("image/")) {
      cb(null, true);
    } else {
      cb(new Error("Only image files are allowed"));
    }
  },
});

// Join an event

app.post("/events/:id/join", requireAuth, async (req, res) => {
  try {
    const id = req.params.id;
    const email = req.user.email;

    const existing = await joinedEventsCollection.findOne({
      eventId: id,
      email: email,
    });

    if (existing) {
      return res.send({
        message: "Already joined",
        alreadyJoined: true,
      });
    }

    await joinedEventsCollection.insertOne({
      eventId: id,
      email: email,
      joinedAt: new Date(),
    });

    res.send({
      message: "Joined successfully",
    });
  } catch (error) {
    console.log("Error joining event:", error);

    res.status(500).send({
      message: "Something went wrong",
      error: error.message,
    });
  }
});

// Get joined events

app.get("/account/joined", requireAuth, async (req, res) => {
  try {
    const email = req.user.email;

    const joins = await joinedEventsCollection.find({ email: email }).toArray();

    const eventIds = joins
      .map((join) => {
        try {
          return new ObjectId(join.eventId);
        } catch {
          return null;
        }
      })
      .filter((id) => id !== null);

    const events = await eventCollection
      .find({
        _id: { $in: eventIds },
      })
      .toArray();

    const result = events.map((event) => {
      const join = joins.find((item) => item.eventId === event._id.toString());

      return withImageUrl({
        ...event,
        joinedAt: join?.joinedAt,
      });
    });

    res.send(result);
  } catch (error) {
    console.log("Error fetching joined events:", error);

    res.status(500).send({
      message: "Failed to fetch joined events",
    });
  }
});

// Create an event

app.post(
  "/events",
  requireAuth,
  upload.single("thumbnail"),
  async (req, res) => {
    try {
      const body = {
        ...req.body,
        eventDate: new Date(req.body.eventDate),
        createdByEmail: req.user.email,
      };

      if (req.file) {
        body.thumbnail = await saveUpload(req.file);
      }

      const result = await eventCollection.insertOne(body);

      res.send({
        message: "Event created successfully",
        insertedId: result.insertedId,
        thumbnail: body.thumbnail ? `${BASE_URL}${body.thumbnail}` : null,
      });
    } catch (error) {
      console.log("Error inserting event:", error);

      res.status(500).send({
        message: "Something went wrong",
        error: error.message,
      });
    }
  },
);

// Insert multiple events

app.post("/events/bulk", async (req, res) => {
  try {
    const events = req.body.map((event) => ({
      ...event,
      eventDate: new Date(event.eventDate),
    }));

    const result = await eventCollection.insertMany(events);

    res.send({
      message: "Events inserted successfully",
      insertedCount: result.insertedCount,
    });
  } catch (error) {
    console.log("Error inserting multiple events:", error);

    res.status(500).send({
      message: "Something went wrong",
      error: error.message,
    });
  }
});

// Get all upcoming events

app.get("/events", async (req, res) => {
  try {
    const events = await eventCollection
      .find({
        eventDate: { $gt: new Date() },
      })
      .sort({ eventDate: 1 })
      .toArray();

    res.send(events.map(withImageUrl));
  } catch (error) {
    console.log("Error fetching events:", error);

    res.status(500).send({
      message: "Failed to fetch events",
    });
  }
});

// Get recent events

app.get("/events/recent", async (req, res) => {
  try {
    const events = await eventCollection
      .find({
        eventDate: { $gt: new Date() },
      })
      .sort({ eventDate: 1 })
      .limit(6)
      .toArray();

    res.send(events.map(withImageUrl));
  } catch (error) {
    console.log("Error fetching recent events:", error);

    res.status(500).send({
      message: "Failed to fetch events",
    });
  }
});

// Get one event by id (including past events, for the detail/edit pages)

app.get("/events/:id", async (req, res) => {
  try {
    const event = await eventCollection.findOne({
      _id: new ObjectId(req.params.id),
    });

    if (!event) {
      return res.status(404).send({ message: "Event not found" });
    }

    res.send(withImageUrl(event));
  } catch {
    return res.status(404).send({ message: "Event not found" });
  }
});

// Check whether the signed-in user already joined an event

app.get("/events/:id/joined", requireAuth, async (req, res) => {
  try {
    const existing = await joinedEventsCollection.findOne({
      eventId: req.params.id,
      email: req.user.email,
    });

    res.send({ joined: Boolean(existing) });
  } catch (error) {
    console.log("Error checking join status:", error);

    res.status(500).send({ message: "Failed to check join status" });
  }
});

// Get events for the management page (only events owned by the user)

app.get("/account/events", requireAuth, async (req, res) => {
  try {
    const category = req.query.category;

    const filter = { createdByEmail: req.user.email };

    if (category && category !== "all") {
      filter.eventType = category;
    }

    const events = await eventCollection
      .find(filter)
      .sort({ eventDate: 1 })
      .toArray();

    // Build the extra fields the manage table shows.
    const result = await Promise.all(
      events.map(async (event) => {
        const attendees = await joinedEventsCollection.countDocuments({
          eventId: event._id.toString(),
        });

        return withStatus(withImageUrl({ ...event, attendees }));
      }),
    );

    res.send(result);
  } catch (error) {
    console.log("Error fetching managed events:", error);

    res.status(500).send({
      message: "Failed to fetch managed events",
    });
  }
});

// Update an event

app.patch(
  "/account/events/:id",
  requireAuth,
  requireOwnership,
  upload.single("thumbnail"),
  async (req, res) => {
    try {
      const id = req.params.id;
      const updates = { ...req.body };

      if (updates.eventDate) {
        updates.eventDate = new Date(updates.eventDate);
      }

      if (req.file) {
        updates.thumbnail = await saveUpload(req.file);
      }

      delete updates._id;

      const result = await eventCollection.updateOne(
        { _id: new ObjectId(id) },
        { $set: updates },
      );

      if (result.matchedCount === 0) {
        return res.status(404).send({
          message: "Event not found",
        });
      }

      res.send({
        message: "Event updated successfully",
      });
    } catch (error) {
      console.log("Error updating event:", error);

      res.status(500).send({
        message: "Failed to update event",
        error: error.message,
      });
    }
  },
);

// Delete an event

app.delete(
  "/account/events/:id",
  requireAuth,
  requireOwnership,
  async (req, res) => {
    try {
      const id = req.params.id;

      const result = await eventCollection.deleteOne({
        _id: new ObjectId(id),
      });

      if (result.deletedCount === 0) {
        return res.status(404).send({
          message: "Event not found",
        });
      }

      res.send({
        message: "Event deleted successfully",
      });
    } catch (error) {
      console.log("Error deleting event:", error);

      res.status(500).send({
        message: "Failed to delete event",
        error: error.message,
      });
    }
  },
);

// Get user profile

app.get("/account/profile", requireAuth, async (req, res) => {
  try {
    const user = await userCollection.findOne({
      _id: new ObjectId(req.user.id),
    });

    res.send({
      name: user?.name,
      email: user?.email,
      createdAt: user?.createdAt,
      updatedAt: user?.updatedAt,
    });
  } catch (error) {
    console.log("Error fetching profile:", error);

    res.status(500).send({
      message: "Failed to load profile",
    });
  }
});

// Update user profile

app.patch("/account/profile", requireAuth, async (req, res) => {
  try {
    const name = req.body.name;

    if (!name || name.trim() === "") {
      return res.status(400).send({
        message: "Name is required",
      });
    }

    await userCollection.updateOne(
      { _id: new ObjectId(req.user.id) },
      {
        $set: { name: name },
      },
    );

    res.send({
      message: "Profile updated successfully",
    });
  } catch (error) {
    console.log("Error updating profile:", error);

    res.status(500).send({
      message: "Failed to update profile",
    });
  }
});

// Newsletter subscription

app.post("/subscribe", async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();

  if (!email.includes("@") || !email.includes(".")) {
    return res.status(400).send({ message: "Enter a valid email address" });
  }

  try {
    await db.collection("subscribers").updateOne(
      { email },
      { $setOnInsert: { email, createdAt: new Date() } },
      { upsert: true },
    );

    res.send({ message: "Subscribed successfully" });
  } catch (error) {
    console.log("Error subscribing:", error);

    res.status(500).send({ message: "Failed to subscribe" });
  }
});

// Start server locally

if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
  });
}

export default app;
