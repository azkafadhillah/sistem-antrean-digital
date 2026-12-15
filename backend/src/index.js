
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}

function withCors(response) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    headers,
  });
}

function getDeviceAuthorized(request, env) {
  const token = env.DEVICE_TOKEN;
  if (!token) return false;

  return request.headers.get("Authorization") ===
    `Bearer ${token}`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders,
      });
    }

    if (!env.QUEUE) {
      return json({ error: "Binding QUEUE belum tersedia" }, 500);
    }

    const id = env.QUEUE.idFromName("antrean-utama");
    const queue = env.QUEUE.get(id);

    // Pemeriksaan API
    if (path === "/health" && method === "GET") {
      return json({
        status: "online",
        service: "antrean-api",
      });
    }

    // Website membaca status antrean
    if (path === "/api/status" && method === "GET") {
      return withCors(await queue.fetch(
        "https://internal/status"
      ));
    }

    if (path === "/api/queue" && method === "GET") {
      return withCors(await queue.fetch(
        "https://internal/status"
      ));
    }

    // Website meminta nomor atau memanggil antrean
    if (
      (path === "/api/take" || path === "/api/next") &&
      method === "POST"
    ) {
      const type = path === "/api/take" ? "take" : "next";

      return queue.fetch("https://internal/enqueue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type }),
      }).then(withCors);
    }

    // Website memeriksa hasil perintah
    const commandMatch = path.match(/^\/api\/command\/([a-f0-9-]+)$/i);

    if (commandMatch && method === "GET") {
      return withCors(await queue.fetch(
        `https://internal/command/${commandMatch[1]}`
      ));
    }

    // Endpoint khusus ESP32: mengambil perintah
    if (path === "/device/command" && method === "GET") {
      if (!getDeviceAuthorized(request, env)) {
        return json({ error: "Unauthorized" }, 401);
      }

      return queue.fetch("https://internal/claim").then(withCors);
    }

    // Endpoint khusus ESP32: mengirim hasil
    if (path === "/device/result" && method === "POST") {
      if (!getDeviceAuthorized(request, env)) {
        return json({ error: "Unauthorized" }, 401);
      }

      return queue.fetch("https://internal/result", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: await request.text(),
      }).then(withCors);
    }

    // ESP32 mengirim kondisi antrean terbaru
    if (path === "/device/status" && method === "POST") {
      if (!getDeviceAuthorized(request, env)) {
        return json({ error: "Unauthorized" }, 401);
      }

      return queue.fetch("https://internal/update-status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: await request.text(),
      }).then(withCors);
    }

    return json({ error: "Endpoint tidak ditemukan" }, 404);
  },
};

export class QueueState {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    // Status terakhir dari ESP32
    if (path === "/status" && method === "GET") {
      const status = await this.ctx.storage.get("status");

      return json(status || {
        device: "belum terhubung",
        sedang_dipanggil: 0,
        nomor_berikutnya: 1,
        jumlah_antrean: 0,
        kapasitas: 5,
        antrean: [],
      });
    }

    // Membuat perintah baru
    if (path === "/enqueue" && method === "POST") {
      const body = await request.json();

      if (!["take", "next"].includes(body.type)) {
        return json({ error: "Jenis perintah tidak valid" }, 400);
      }

      const pending =
        await this.ctx.storage.get("pending") || [];

      if (pending.length >= 20) {
        return json({
          berhasil: false,
          pesan: "Antrean perintah sedang penuh",
        }, 429);
      }

      const command = {
        id: crypto.randomUUID(),
        type: body.type,
        created_at: Date.now(),
      };

      pending.push(command);
      await this.ctx.storage.put("pending", pending);

      return json({
        berhasil: true,
        command_id: command.id,
        status: "menunggu_esp32",
      }, 202);
    }

    // ESP32 mengambil perintah berikutnya
    if (path === "/claim" && method === "GET") {
      let active =
        await this.ctx.storage.get("active");

      if (!active) {
        const pending =
          await this.ctx.storage.get("pending") || [];

        if (pending.length === 0) {
          return new Response(null, { status: 204 });
        }

        active = pending.shift();

        await this.ctx.storage.put("pending", pending);
        await this.ctx.storage.put("active", active);
      }

      return json({
        tersedia: true,
        command: active,
      });
    }

    // ESP32 mengirim hasil pelaksanaan
    if (path === "/result" && method === "POST") {
      const body = await request.json();
      const active =
        await this.ctx.storage.get("active");

      if (!active || active.id !== body.id) {
        return json({
          error: "ID perintah tidak cocok",
        }, 409);
      }

      const result = {
        selesai: true,
        berhasil: body.berhasil === true,
        data: body.data || null,
        pesan: body.pesan || "",
        completed_at: Date.now(),
      };

      await this.ctx.storage.put(
        `result:${body.id}`,
        result
      );

      if (body.status) {
        await this.ctx.storage.put("status", {
          ...body.status,
          device: "online",
          updated_at: Date.now(),
        });
      }

      await this.ctx.storage.delete("active");

      return json({ berhasil: true });
    }

    // ESP32 mengirim status secara berkala
    if (path === "/update-status" && method === "POST") {
      const status = await request.json();

      await this.ctx.storage.put("status", {
        ...status,
        device: "online",
        updated_at: Date.now(),
      });

      return json({ berhasil: true });
    }

    // Website memeriksa hasil perintah
    const match = path.match(/^\/command\/([a-f0-9-]+)$/i);

    if (match && method === "GET") {
      const id = match[1];
      const result =
        await this.ctx.storage.get(`result:${id}`);

      if (result) {
        return json(result);
      }

      return json({
        selesai: false,
        status: "menunggu_esp32",
      }, 202);
    }

    return json({ error: "Endpoint internal tidak ditemukan" }, 404);
  }
}
