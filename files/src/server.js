const cors = require("cors");
require("dotenv").config();
'use strict';

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { PrismaClient } = require('@prisma/client');
const { startHotspotJob } = require('./jobs/hotspotJob');
const hotspotRoutes = require('./routes/hotspotRoutes');

const { PrismaPg } = require('@prisma/adapter-pg');
const pg = require('pg');

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

const app = express();

// Express CORS
app.use(cors({
  origin: "http://localhost:3000",
  credentials: true
}));

app.use(express.json());
app.use('/api/hotspots', hotspotRoutes(prisma));

const server = http.createServer(app);

// 🔥 Socket.io CORS (THIS WAS MISSING)
const io = new Server(server, {
  cors: {
    origin: "http://localhost:3000",
    methods: ["GET", "POST"],
    credentials: true
  }
});

io.on('connection', (socket) => {
  console.log('[WS] Client connected:', socket.id);

  // Join police room
  socket.join('police');

  console.log(`[WS] ${socket.id} joined police room`);
});

startHotspotJob(prisma, io);

const PORT = 4000;

server.listen(PORT, () => {
  console.log(`[EchoSafe] Server running on port ${PORT}`);
});

process.on('SIGTERM', () => {
  server.close(() => prisma.$disconnect());
});
