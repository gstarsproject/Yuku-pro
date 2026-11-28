import { Client } from "pg";
interface Env { HYPERDRIVE: Hyperdrive; AUTH_IP_LIMITER: RateLimit; AUTH_ID_LIMITER: RateLimit; USER_ACTION_LIMITER: RateLimit; AWS_ACCESS_KEY_ID: string; AWS_SECRET_ACCESS_KEY: string; AWS_ENDPOINT_URL_S3: string; AWS_REGION: string; APP_ENV?: string; ADMIN_BOOTSTRAP_TOKEN?: string; MIDTRANS_SERVER_KEY?: string; MIDTRANS_IS_PRODUCTION?: string; }
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization", "Content-Type": "application/json; charset=utf-8" };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: cors });
// Preview auth throttling: approximate IP and per-identifier limits; production remains unchanged.
async function authRateLimit(env: Env, request: Request, scope: "register" | "login", identifier?: string) {
  if (!identifier) {
    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    const ipResult = await env.AUTH_IP_LIMITER.limit({ key: ip });
    if (!ipResult.success) return json({ success: false, message: "Terlalu banyak percobaan. Coba lagi sebentar." }, 429);
  } else {
    const idResult = await env.AUTH_ID_LIMITER.limit({ key: scope + ":" + identifier });
    if (!idResult.success) return json({ success: false, message: "Terlalu banyak percobaan untuk akun ini. Coba lagi sebentar." }, 429);
  }
  return null;
}
async function userActionRateLimit(env: Env, userId: string, action: string) {
  const result = await env.USER_ACTION_LIMITER.limit({ key: action + ":" + userId });
  return result.success ? null : json({ success: false, message: "Aktivitas terlalu cepat. Coba lagi sebentar." }, 429);
}
async function db<T>(env: Env, fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  try { await c.connect(); return await fn(c); } finally { await c.end().catch(() => undefined); }
}

const TOKEN_TTL_SECONDS = 28800;
const MAX_POST_CONTENT_LENGTH = 2000;
const encoder = new TextEncoder();
const toHex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
async function sha256(value: string) {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

const awsEncode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
const hexBytes = (value: ArrayBuffer) => toHex(new Uint8Array(value));
async function hmacBytes(key: ArrayBuffer | Uint8Array, value: string) {
  const imported = await crypto.subtle.importKey("raw", key instanceof Uint8Array ? key.slice().buffer as ArrayBuffer : key, {name:"HMAC",hash:"SHA-256"}, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, encoder.encode(value)));
}
function isValidMediaItem(item: unknown, userId: string): item is { objectKey: string; mediaType: "IMAGE" | "VIDEO"; contentType: string; byteSize: number | string } {
  if (!item || typeof item !== "object") return false;
  const media = item as Record<string, unknown>;
  const contentType = typeof media.contentType === "string" ? media.contentType.toLowerCase() : "";
  const mediaType = media.mediaType;
  const extensionByType: Record<string, string> = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "video/mp4": "mp4",
    "video/quicktime": "mov",
  };
  const extension = extensionByType[contentType];
  const expectedMediaType = contentType.startsWith("image/") ? "IMAGE" : contentType.startsWith("video/") ? "VIDEO" : "";
  const byteSize = Number(media.byteSize);
  const key = typeof media.objectKey === "string" ? media.objectKey : "";
  const filename = key.startsWith("users/" + userId + "/") ? key.slice(("users/" + userId + "/").length) : "";
  const maxBytes = expectedMediaType === "VIDEO" ? 100 * 1024 * 1024 : 20 * 1024 * 1024;
  return !!extension && mediaType === expectedMediaType &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|gif|mp4|mov)$/i.test(filename) &&
    filename.toLowerCase().endsWith("." + extension) &&
    Number.isSafeInteger(byteSize) && byteSize >= 1 && byteSize <= maxBytes;
}
async function presignMedia(env: Env, method: "GET"|"PUT"|"HEAD", objectKey: string, expires = 900, contentType?: string) {
  const now = new Date(), stamp = now.toISOString().replace(/[:-]|\.\d{3}/g,""), date = stamp.slice(0,8);
  const endpoint = new URL(env.AWS_ENDPOINT_URL_S3);
  const canonicalUri = "/" + ["mavo-media", ...objectKey.split("/")].map(awsEncode).join("/");
  const scope = date + "/" + env.AWS_REGION + "/s3/aws4_request";
  const signedHeaders = contentType ? "content-type;host" : "host";
  const params: [string,string][] = [
    ["X-Amz-Algorithm","AWS4-HMAC-SHA256"],
    ["X-Amz-Credential",env.AWS_ACCESS_KEY_ID + "/" + scope],
    ["X-Amz-Date",stamp],
    ["X-Amz-Expires",String(expires)],
    ["X-Amz-SignedHeaders",signedHeaders]
  ];
  const canonicalQuery = params.map(([k,v])=>[awsEncode(k),awsEncode(v)] as const).sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0).map(([k,v])=>k+"="+v).join("&");
  const canonicalHeaders = contentType ? "content-type:"+contentType.trim().toLowerCase()+"\nhost:"+endpoint.host+"\n" : "host:"+endpoint.host+"\n";
  const canonicalRequest = method+"\n"+canonicalUri+"\n"+canonicalQuery+"\n"+canonicalHeaders+"\n"+signedHeaders+"\nUNSIGNED-PAYLOAD";
  const stringToSign = "AWS4-HMAC-SHA256\n"+stamp+"\n"+scope+"\n"+await sha256(canonicalRequest);
  const kDate = await hmacBytes(encoder.encode("AWS4"+env.AWS_SECRET_ACCESS_KEY),date);
  const kRegion = await hmacBytes(kDate,env.AWS_REGION);
  const kService = await hmacBytes(kRegion,"s3");
  const kSigning = await hmacBytes(kService,"aws4_request");
  const signature = hexBytes(await crypto.subtle.sign("HMAC",await crypto.subtle.importKey("raw",kSigning,{name:"HMAC",hash:"SHA-256"},false,["sign"]),encoder.encode(stringToSign)));
  return endpoint.origin+canonicalUri+"?"+canonicalQuery+"&X-Amz-Signature="+signature;
}

const PASSWORD_HASH_ITERATIONS = 100000; // Cloudflare Workers WebCrypto supports at most 100,000 PBKDF2 iterations.
async function makePasswordHash(password: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: PASSWORD_HASH_ITERATIONS, hash: "SHA-256" }, key, 256));
  return "pbkdf2$" + PASSWORD_HASH_ITERATIONS + "$" + toHex(salt) + "$" + toHex(bits);
}
async function checkPassword(password: string, stored: string) {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2" || Number(parts[1]) !== PASSWORD_HASH_ITERATIONS ||
      !/^[a-f0-9]{32}$/i.test(parts[2]) || !/^[a-f0-9]{64}$/i.test(parts[3])) return false;
  const salt = new Uint8Array(parts[2].match(/../g)!.map(v => parseInt(v, 16)));
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: Number(parts[1]), hash: "SHA-256" }, key, 256));
  const actual = toHex(bits), expected = parts[3].toLowerCase();
  if (actual.length !== expected.length) return false;
  let mismatch = 0;
  for (let i = 0; i < actual.length; i++) mismatch |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return mismatch === 0;
}
async function createUserSession(c: Client, user: {id:string;email:string;role:string;displayName:string|null}) {
  const token = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
  const tokenHash = await sha256(token);
  await c.query('INSERT INTO "UserSession" ("id","userId","tokenHash","expiresAt") VALUES ($1,$2,$3,NOW() + INTERVAL \'8 hours\')',
    [crypto.randomUUID(), user.id, tokenHash]);
  return { accessToken: token, tokenType: "Bearer", expiresIn: TOKEN_TTL_SECONDS, user };
}
class RequestBodyError extends Error {
  constructor(message: string, readonly status: 400 | 413) { super(message); this.name = "RequestBodyError"; }
}
async function readRequestBody(request: Request) {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null) {
    const size = Number(declaredLength);
    if (!Number.isSafeInteger(size) || size < 0 || size > 8192) throw new RequestBodyError("Ukuran data terlalu besar. Maksimal 8 KB.",413);
  }
  if (!request.body) throw new RequestBodyError("Data request wajib diisi.",400);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 8192) {
        await reader.cancel();
        throw new RequestBodyError("Ukuran data terlalu besar. Maksimal 8 KB.",413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new RequestBodyError("Format JSON tidak valid.",400);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new RequestBodyError("Data JSON harus berupa objek.",400);
  return parsed as Record<string, unknown>;
}
async function getSessionUser(c: Client, request: Request) {
  const header = request.headers.get("authorization") || "";
  if (!header.startsWith("Bearer ")) return null;
  const token = header.slice(7).trim();
  if (!/^[a-f0-9]{64}$/i.test(token)) return null;
  const tokenHash = await sha256(token);
  const result = await c.query(
    'SELECT u."id",u."email",u."phone",u."role",p."displayName",p."avatarUrl",p."bio",p."city",p."province",u."createdAt" FROM "UserSession" s JOIN "User" u ON u."id"=s."userId" LEFT JOIN "Profile" p ON p."userId"=u."id" WHERE s."tokenHash"=$1 AND s."expiresAt">NOW() AND u."status"=\'ACTIVE\' AND u."role"<>\'ADMIN\' LIMIT 1',
    [tokenHash]);
  return result.rows[0] || null;
}
async function getAdminSessionUser(c: Client, request: Request) {
  const header = request.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!/^[a-f0-9]{64}$/i.test(token)) return null;
  const tokenHash = await sha256(token);
  const result = await c.query(
    'SELECT u."id" FROM "UserSession" s JOIN "User" u ON u."id"=s."userId" WHERE s."tokenHash"=$1 AND s."expiresAt">NOW() AND u."role"=\'ADMIN\' AND u."status"=\'ACTIVE\' LIMIT 1',
    [tokenHash]);
  return result.rows[0] || null;
}

export default {
 async fetch(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url), path = url.pathname;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

  if (path === "/api/v1/auth/register" && request.method === "POST") {
   try {
    const ipLimit = await authRateLimit(env, request, "register");
    if (ipLimit) return ipLimit;
    const body = await readRequestBody(request);
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
    const identityLimit = await authRateLimit(env, request, "register", email);
    if (identityLimit) return identityLimit;
    const password = typeof body.password === "string" ? body.password : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 10 || password.length > 128 || displayName.length < 2 || displayName.length > 40)
      return json({success:false,message:"Email, password (10–128 karakter), atau nama tidak valid"},400);
    const passwordHash = await makePasswordHash(password);
    return await db(env, async c => {
      await c.query("BEGIN");
      try {
       const id = crypto.randomUUID();
       await c.query('INSERT INTO "User" ("id","email","passwordHash","role","status","updatedAt") VALUES ($1,$2,$3,$4,$5,NOW())',[id,email,passwordHash,"CUSTOMER","ACTIVE"]);
       await c.query('INSERT INTO "Profile" ("id","userId","displayName","updatedAt") VALUES ($1,$2,$3,NOW())',[crypto.randomUUID(),id,displayName]);
       const session = await createUserSession(c,{id,email,role:"CUSTOMER",displayName});
       await c.query("COMMIT");
       return json({success:true,data:session},201);
      } catch(e) {
       await c.query("ROLLBACK");
       if ((e as {code?:string})?.code === "23505") return json({success:false,message:"Email sudah terdaftar"},409);
       throw e;
      }
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Registration failed",e); return json({success:false,message:"Pendaftaran gagal. Periksa data dan coba lagi."},400); }
  }
  if (path === "/api/v1/auth/user/login" && request.method === "POST") {
   try {
    const ipLimit = await authRateLimit(env, request, "login");
    if (ipLimit) return ipLimit;
    const body = await readRequestBody(request);
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const identityLimit = await authRateLimit(env, request, "login", email);
    if (identityLimit) return identityLimit;
    if (!email || !password || password.length > 128) return json({success:false,message:"Email atau password tidak valid"},400);
    return await db(env, async c => {
      const result = await c.query('SELECT u."id",u."email",u."passwordHash",u."role",u."status",p."displayName" FROM "User" u LEFT JOIN "Profile" p ON p."userId"=u."id" WHERE u."email"=$1 LIMIT 1',[email]);
      const user = result.rows[0];
      if (!user || user.role === "ADMIN" || user.status !== "ACTIVE" || !(await checkPassword(password,user.passwordHash)))
        return json({success:false,message:"Email atau password tidak valid"},401);
      return json({success:true,data:await createUserSession(c,{id:user.id,email:user.email,role:user.role,displayName:user.displayName})});
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("User login failed",e); return json({success:false,message:"Login gagal. Coba lagi."},400); }
  }

  if (path === "/api/v1/admin/bootstrap" && request.method === "POST") {
   try {
    if (env.APP_ENV !== "preview" || !env.ADMIN_BOOTSTRAP_TOKEN || env.ADMIN_BOOTSTRAP_TOKEN.length < 32)
      return json({success:false,message:"Provisioning admin tidak tersedia."},404);
    const ipLimit = await authRateLimit(env, request, "login");
    if (ipLimit) return ipLimit;
    const supplied = request.headers.get("x-admin-bootstrap-token") || "";
    const expectedHash = await sha256(env.ADMIN_BOOTSTRAP_TOKEN);
    const suppliedHash = await sha256(supplied);
    let mismatch = expectedHash.length ^ suppliedHash.length;
    for (let i = 0; i < Math.min(expectedHash.length, suppliedHash.length); i++) mismatch |= expectedHash.charCodeAt(i) ^ suppliedHash.charCodeAt(i);
    if (mismatch !== 0) return json({success:false,message:"Token provisioning tidak valid."},401);
    const body = await readRequestBody(request);
    const password = typeof body.password === "string" ? body.password : "";
    const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "MAVO Super Admin";
    const email = "mavoapp94@gmail.com";
    if (password.length < 16 || password.length > 128 || displayName.length < 2 || displayName.length > 60)
      return json({success:false,message:"Password minimal 16 karakter dan nama 2–60 karakter."},400);
    const passwordHash = await makePasswordHash(password);
    return await db(env, async c => {
      await c.query("BEGIN");
      try {
       const existingAdmins = await c.query('SELECT COUNT(*)::int AS count FROM "User" WHERE "role"=\'ADMIN\'');
       if (Number(existingAdmins.rows[0].count) > 0) {
        await c.query("ROLLBACK");
        return json({success:false,message:"Admin sudah ada. Bootstrap satu kali telah dikunci."},409);
       }
       const existingUser = await c.query('SELECT "id" FROM "User" WHERE lower("email")=$1 LIMIT 1',[email]);
       if (existingUser.rows[0]) {
        await c.query("ROLLBACK");
        return json({success:false,message:"Email sudah terdaftar. Tidak ada perubahan akun."},409);
       }
       const id = crypto.randomUUID();
       await c.query('INSERT INTO "User" ("id","email","passwordHash","role","status","updatedAt") VALUES ($1,$2,$3,\'ADMIN\',\'ACTIVE\',NOW())',[id,email,passwordHash]);
       await c.query('INSERT INTO "Profile" ("id","userId","displayName","updatedAt") VALUES ($1,$2,$3,NOW())',[crypto.randomUUID(),id,displayName]);
       await c.query("COMMIT");
       return json({success:true,message:"Akun admin Preview berhasil dibuat.",data:{id,email,role:"ADMIN",status:"ACTIVE"}},201);
      } catch(e) {
       await c.query("ROLLBACK");
       if ((e as {code?:string})?.code === "23505") return json({success:false,message:"Email sudah terdaftar."},409);
       throw e;
      }
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Admin bootstrap failed",e); return json({success:false,message:"Provisioning admin gagal."},503); }
  }

  if (path === "/api/v1/admin/login" && request.method === "POST") {
   try {
    const ipLimit = await authRateLimit(env, request, "login");
    if (ipLimit) return ipLimit;
    const body = await readRequestBody(request);
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const identityLimit = await authRateLimit(env, request, "login", email);
    if (identityLimit) return identityLimit;
    if (!email || !password || password.length > 128) return json({success:false,message:"Email atau password tidak valid"},400);
    return await db(env, async c => {
      const result = await c.query('SELECT u."id",u."email",u."passwordHash",u."role",u."status",p."displayName" FROM "User" u LEFT JOIN "Profile" p ON p."userId"=u."id" WHERE u."email"=$1 LIMIT 1',[email]);
      const user = result.rows[0];
      if (!user || user.role !== "ADMIN" || user.status !== "ACTIVE" || !(await checkPassword(password,user.passwordHash)))
        return json({success:false,message:"Email atau password admin tidak valid"},401);
      const session = await createUserSession(c,{id:user.id,email:user.email,role:user.role,displayName:user.displayName});
      return json({success:true,data:session});
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Admin login failed",e); return json({success:false,message:"Login admin gagal. Coba lagi."},503); }
  }

  if (path === "/api/v1/admin/overview" && request.method === "GET") {
   try {
    return await db(env, async c => {
      const header = request.headers.get("authorization") || "";
      const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
      if (!/^[a-f0-9]{64}$/i.test(token)) return json({success:false,message:"Sesi admin tidak valid."},401);
      const tokenHash = await sha256(token);
      const auth = await c.query('SELECT u."id" FROM "UserSession" s JOIN "User" u ON u."id"=s."userId" WHERE s."tokenHash"=$1 AND s."expiresAt">NOW() AND u."role"=\'ADMIN\' AND u."status"=\'ACTIVE\' LIMIT 1',[tokenHash]);
      if (!auth.rows[0]) return json({success:false,message:"Akses khusus admin. Silakan login kembali."},401);
      const [users, providers, bookings, disputes] = await Promise.all([
        c.query('SELECT COUNT(*)::int AS count FROM "User"'),
        c.query('SELECT COUNT(*)::int AS count FROM "User" WHERE "role"=\'PROVIDER\' AND "status"=\'ACTIVE\''),
        c.query('SELECT COUNT(*)::int AS count FROM "Booking" WHERE "createdAt">=date_trunc(\'day\',NOW())'),
        c.query('SELECT COUNT(*)::int AS count FROM "Dispute" WHERE "status"=\'OPEN\'')
      ]);
      return json({success:true,data:{totalUsers:users.rows[0].count,activeProviders:providers.rows[0].count,bookingsToday:bookings.rows[0].count,openDisputes:disputes.rows[0].count,generatedAt:new Date().toISOString()}});
    });
   } catch(e) { console.error("Admin overview failed",e); return json({success:false,message:"Data dashboard admin gagal dimuat."},503); }
  }

  if (path === "/api/v1/provider/verification/document-upload-url" && request.method === "POST") {
    try {
      const body = await readRequestBody(request);
      const contentType = typeof body.contentType === "string" ? body.contentType.toLowerCase() : "";
      const byteSize = Number(body.byteSize || 0);
      const extensions: Record<string,string> = {"image/jpeg":"jpg","image/png":"png","image/webp":"webp"};
      const extension = extensions[contentType];
      if (!extension || !Number.isSafeInteger(byteSize) || byteSize < 1 || byteSize > 10*1024*1024)
        return json({success:false,message:"Dokumen harus JPG, PNG, atau WEBP maksimal 10 MB."},400);
      return await db(env, async c => {
        const user = await getSessionUser(c,request);
        if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
        if (user.role !== "PROVIDER") return json({success:false,message:"Akun provider diperlukan."},403);
        const limited = await userActionRateLimit(env,user.id,"provider-document-upload"); if (limited) return limited;
        const objectKey = "provider-verification/"+user.id+"/"+crypto.randomUUID()+"."+extension;
        const uploadUrl = await presignMedia(env,"PUT",objectKey,900,contentType);
        return json({success:true,data:{objectKey,uploadUrl,method:"PUT",headers:{"Content-Type":contentType},expiresIn:900}});
      });
    } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Provider document upload URL failed",e); return json({success:false,message:"Tidak dapat menyiapkan unggahan dokumen."},503); }
  }
  if (path === "/api/v1/provider/verification" && request.method === "GET") {
    try { return await db(env, async c => {
      const user = await getSessionUser(c,request);
      if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      if (user.role !== "PROVIDER") return json({success:false,message:"Akun provider diperlukan."},403);
      const provider = await c.query('SELECT "verificationStatus" FROM "ProviderProfile" WHERE "userId"=$1 LIMIT 1',[user.id]);
      if (!provider.rows[0]) return json({success:false,message:"Profil provider belum tersedia."},404);
      const docs = await c.query('SELECT "id","documentType","status","createdAt","reviewedAt" FROM "VerificationDocument" WHERE "userId"=$1 AND "documentType"=\'PROVIDER_IDENTITY\' ORDER BY "createdAt" DESC LIMIT 5',[user.id]);
      return json({success:true,data:{verificationStatus:provider.rows[0].verificationStatus,documents:docs.rows}});
    }); } catch(e) { console.error("Provider verification status failed",e); return json({success:false,message:"Status verifikasi provider gagal dimuat."},503); }
  }
  if (path === "/api/v1/provider/verification" && request.method === "POST") {
    try {
      const body = await readRequestBody(request);
      const documentKeys = Array.isArray(body.documentKeys) ? body.documentKeys : [];
      if (documentKeys.length < 1 || documentKeys.length > 3 || documentKeys.some(k=>typeof k!=="string"))
        return json({success:false,message:"Lampirkan 1–3 dokumen identitas atau portofolio."},400);
      return await db(env, async c => {
        const user = await getSessionUser(c,request);
        if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
        if (user.role !== "PROVIDER") return json({success:false,message:"Akun provider diperlukan."},403);
        const limited = await userActionRateLimit(env,user.id,"provider-verification-submit"); if (limited) return limited;
        const provider = await c.query('SELECT "id","verificationStatus" FROM "ProviderProfile" WHERE "userId"=$1 LIMIT 1',[user.id]);
        if (!provider.rows[0]) return json({success:false,message:"Profil provider belum tersedia."},404);
        if (provider.rows[0].verificationStatus === "PENDING") return json({success:false,message:"Pengajuan provider sedang ditinjau."},409);
        if (provider.rows[0].verificationStatus === "VERIFIED") return json({success:false,message:"Provider sudah terverifikasi."},409);
        const prefix = "provider-verification/"+user.id+"/";
        for (const key of documentKeys as string[]) {
          const name = key.startsWith(prefix) ? key.slice(prefix.length) : "";
          if (!/^[0-9a-f-]{36}\.(jpg|png|webp)$/i.test(name)) return json({success:false,message:"Dokumen verifikasi tidak valid."},400);
          const headUrl = await presignMedia(env,"HEAD",key,300);
          const head = await fetch(headUrl,{method:"HEAD"});
          if (!head.ok) return json({success:false,message:"Ada dokumen yang belum berhasil diunggah."},400);
          const size = Number(head.headers.get("content-length") || 0);
          if (!Number.isSafeInteger(size) || size<1 || size>10*1024*1024) return json({success:false,message:"Ukuran dokumen tidak valid."},400);
        }
        await c.query("BEGIN");
        try {
          await c.query('UPDATE "VerificationDocument" SET "status"=\'REJECTED\' WHERE "userId"=$1 AND "documentType"=\'PROVIDER_IDENTITY\' AND "status"=\'PENDING\'',[user.id]);
          for (const key of documentKeys as string[]) {
            await c.query('INSERT INTO "VerificationDocument" ("id","userId","documentType","storageKey","status","createdAt") VALUES ($1,$2,\'PROVIDER_IDENTITY\',$3,\'PENDING\',NOW())',[crypto.randomUUID(),user.id,key]);
          }
          await c.query('UPDATE "ProviderProfile" SET "verificationStatus"=\'PENDING\' WHERE "userId"=$1',[user.id]);
          await c.query("COMMIT");
          return json({success:true,message:"Dokumen provider berhasil dikirim untuk ditinjau.",data:{verificationStatus:"PENDING"}},201);
        } catch(e) { await c.query("ROLLBACK"); throw e; }
      });
    } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Provider verification submit failed",e); return json({success:false,message:"Pengajuan verifikasi provider gagal disimpan."},503); }
  }
  if (path === "/api/v1/admin/providers/pending" && request.method === "GET") {
    try { return await db(env, async c => {
      const admin = await getAdminSessionUser(c,request);
      if (!admin) return json({success:false,message:"Akses khusus admin."},401);
      const result = await c.query('SELECT pp."id",pp."userId",pp."headline",pp."experienceYears",pp."verificationStatus",pr."displayName",pr."username",COALESCE((SELECT json_agg(json_build_object(\'id\',vd."id",\'storageKey\',vd."storageKey",\'status\',vd."status",\'createdAt\',vd."createdAt")) FROM "VerificationDocument" vd WHERE vd."userId"=pp."userId" AND vd."documentType"=\'PROVIDER_IDENTITY\' AND vd."status"=\'PENDING\'),\'[]\'::json) AS "documents" FROM "ProviderProfile" pp JOIN "Profile" pr ON pr."userId"=pp."userId" WHERE pp."verificationStatus"=\'PENDING\' ORDER BY pp."userId" LIMIT 100');
      const data = await Promise.all(result.rows.map(async (row: any) => ({
        ...row,
        documents: await Promise.all((Array.isArray(row.documents) ? row.documents : []).map(async (doc: any) => ({
          ...doc,
          downloadUrl: await presignMedia(env,"GET",doc.storageKey,900),
        }))),
      })));
      return json({success:true,count:result.rowCount,data});
    }); } catch(e) { console.error("Pending providers failed",e); return json({success:false,message:"Daftar verifikasi provider gagal dimuat."},503); }
  }
  const providerReviewMatch = path.match(/^\/api\/v1\/admin\/providers\/([0-9a-f-]{36})\/review$/i);
  if (providerReviewMatch && request.method === "POST") {
    try {
      const body = await readRequestBody(request);
      const status = typeof body.status === "string" ? body.status.toUpperCase() : "";
      if (!["VERIFIED","REJECTED"].includes(status)) return json({success:false,message:"Status review tidak valid."},400);
      return await db(env, async c => {
        const admin = await getAdminSessionUser(c,request);
        if (!admin) return json({success:false,message:"Akses khusus admin."},401);
        await c.query("BEGIN");
        try {
          const updated = await c.query('UPDATE "ProviderProfile" SET "verificationStatus"=$1 WHERE "id"=$2 AND "verificationStatus"=\'PENDING\' RETURNING "id","userId","verificationStatus"',[status,providerReviewMatch[1]]);
          if (!updated.rows[0]) { await c.query("ROLLBACK"); return json({success:false,message:"Pengajuan provider tidak ditemukan atau sudah ditinjau."},404); }
          await c.query('UPDATE "VerificationDocument" SET "status"=$1,"reviewedAt"=NOW() WHERE "userId"=$2 AND "documentType"=\'PROVIDER_IDENTITY\' AND "status"=\'PENDING\'',[status==="VERIFIED"?"APPROVED":"REJECTED",updated.rows[0].userId]);
          await c.query("COMMIT");
          return json({success:true,data:updated.rows[0]});
        } catch(e) { await c.query("ROLLBACK"); throw e; }
      });
    } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Provider review failed",e); return json({success:false,message:"Review provider gagal diproses."},503); }
  }

  if (path === "/api/v1/provider/me" && request.method === "GET") {
    try {
      return await db(env, async c => {
        const user = await getSessionUser(c, request);
        if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
        if (user.role !== "PROVIDER") return json({success:false,message:"Akun ini belum menjadi provider."},403);
        const result = await c.query(
          'SELECT pp."id",pp."verificationStatus",pp."headline",pp."languages",pp."experienceYears",pp."averageRating",pp."reviewCount",pp."completedBookings",pr."displayName",pr."bio" FROM "ProviderProfile" pp JOIN "Profile" pr ON pr."userId"=pp."userId" WHERE pp."userId"=$1 LIMIT 1',
          [user.id],
        );
        if (!result.rows[0]) return json({success:false,message:"Profil provider belum tersedia."},404);
        const services = await c.query('SELECT COUNT(*)::int AS count FROM "Service" WHERE "providerId"=$1',[result.rows[0].id]);
        return json({success:true,data:{...result.rows[0],serviceCount:services.rows[0]?.count ?? 0}});
      });
    } catch(e) { console.error("Provider profile failed",e); return json({success:false,message:"Profil provider gagal dimuat."},503); }
  }
  if (path === "/api/v1/provider/onboard" && request.method === "POST") {
    try {
      return await db(env, async c => {
        const user = await getSessionUser(c, request);
        if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
        if (user.role === "ADMIN") return json({success:false,message:"Akun admin tidak dapat menjadi provider."},403);
        const limited = await userActionRateLimit(env, user.id, "provider-onboard"); if (limited) return limited;
        const body = await readRequestBody(request);
        const headline = typeof body.headline === "string" ? body.headline.trim().slice(0,120) : "";
        const experienceYears = Number.isInteger(body.experienceYears) ? Number(body.experienceYears) : 0;
        const languages = Array.isArray(body.languages) ? body.languages.filter((v: unknown) => typeof v === "string").slice(0,10).map((v: string) => v.trim().slice(0,40)).filter(Boolean) : [];
        if (headline.length < 5 || experienceYears < 0 || experienceYears > 60) return json({success:false,message:"Headline minimal 5 karakter dan pengalaman harus 0–60 tahun."},400);
        await c.query("BEGIN");
        try {
          await c.query('UPDATE "User" SET "role"=\'PROVIDER\',"updatedAt"=NOW() WHERE "id"=$1 AND "status"=\'ACTIVE\' AND "role" IN (\'CUSTOMER\',\'PROVIDER\')',[user.id]);
          const provider = await c.query(
            'INSERT INTO "ProviderProfile" ("id","userId","verificationStatus","headline","languages","experienceYears") VALUES ($1,$2,\'NOT_STARTED\',$3,$4,$5) ON CONFLICT ("userId") DO UPDATE SET "headline"=EXCLUDED."headline","languages"=EXCLUDED."languages","experienceYears"=EXCLUDED."experienceYears" RETURNING "id","verificationStatus","headline","languages","experienceYears"',
            [crypto.randomUUID(),user.id,headline,languages,experienceYears],
          );
          await c.query("COMMIT");
          return json({success:true,message:"Pendaftaran provider berhasil. Profil menunggu proses verifikasi.",data:provider.rows[0]},201);
        } catch(e) { await c.query("ROLLBACK"); throw e; }
      });
    } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Provider onboarding failed",e); return json({success:false,message:"Pendaftaran provider gagal diproses."},503); }
  }

  if (path === "/api/v1/auth/logout" && request.method === "POST") {
   try {
    const header = request.headers.get("authorization") || "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (/^[a-f0-9]{64}$/i.test(token)) {
      const tokenHash = await sha256(token);
      await db(env, c => c.query('DELETE FROM "UserSession" WHERE "tokenHash"=$1',[tokenHash]));
    }
    return json({success:true,message:"Sesi telah diakhiri"});
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Logout failed",e); return json({success:false,message:"Tidak dapat mengakhiri sesi"},503); }
  }
  if (path === "/api/v1/auth/change-password" && request.method === "POST") {
   try {
    const body = await readRequestBody(request);
    const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : "";
    const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";
    if (newPassword.length < 10 || newPassword.length > 128 || currentPassword.length > 128 || newPassword === currentPassword)
      return json({success:false,message:"Password baru harus 10–128 karakter dan berbeda dari password lama."},400);
    return await db(env, async c => {
      const user = await getSessionUser(c,request);
      if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      const stored = await c.query('SELECT "passwordHash" FROM "User" WHERE "id"=$1 LIMIT 1',[user.id]);
      if (!stored.rows[0] || !(await checkPassword(currentPassword,stored.rows[0].passwordHash)))
        return json({success:false,message:"Password saat ini tidak sesuai."},401);
      const hash = await makePasswordHash(newPassword);
      await c.query('UPDATE "User" SET "passwordHash"=$2,"updatedAt"=NOW() WHERE "id"=$1',[user.id,hash]);
      const header = request.headers.get("authorization") || "";
      const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
      if (/^[a-f0-9]{64}$/i.test(token)) {
        const tokenHash = await sha256(token);
        await c.query('DELETE FROM "UserSession" WHERE "userId"=$1 AND "tokenHash"<>$2',[user.id,tokenHash]);
      }
      return json({success:true,message:"Password berhasil diperbarui. Sesi di perangkat lain telah diakhiri."});
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Change password failed",e); return json({success:false,message:"Password gagal diperbarui."},503); }
  }
  if (path === "/api/v1/auth/logout-all" && request.method === "POST") {
   try {
    return await db(env, async c => {
      const user = await getSessionUser(c,request);
      if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      await c.query('DELETE FROM "UserSession" WHERE "userId"=$1',[user.id]);
      return json({success:true,message:"Semua sesi telah diakhiri. Silakan login kembali."});
    });
   } catch(e) { console.error("Logout all failed",e); return json({success:false,message:"Tidak dapat mengakhiri semua sesi."},503); }
  }

  if (path === "/api/v1/auth/me" && request.method === "GET") {
   try {
    return await db(env, async c => {
      const user = await getSessionUser(c,request);
      return user ? json({success:true,data:user}) : json({success:false,message:"Sesi tidak valid atau kedaluwarsa"},401);
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Session lookup failed",e); return json({success:false,message:"Tidak dapat memeriksa sesi"},503); }
  }

  // Creator Verified: user status and application.
  if (path === "/api/v1/creator-verification/me" && request.method === "GET") {
   try { return await db(env, async c => {
    const user = await getSessionUser(c,request);
    if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
    const result = await c.query('SELECT "id","status","creatorName","handle","category","reason","documentKeys","rejectionReason","submittedAt","reviewedAt" FROM "CreatorVerificationRequest" WHERE "userId"=$1 LIMIT 1',[user.id]);
    return json({success:true,data:result.rows[0] || null});
   }); } catch(e) { console.error("Creator verification status failed",e); return json({success:false,message:"Status verifikasi gagal dimuat."},503); }
  }
  if (path === "/api/v1/creator-verification/document-upload-url" && request.method === "POST") {
   try {
    const body = await readRequestBody(request);
    const contentType = typeof body.contentType === "string" ? body.contentType.toLowerCase() : "";
    const byteSize = Number(body.byteSize || 0);
    const extensions: Record<string,string> = {"image/jpeg":"jpg","image/png":"png","image/webp":"webp"};
    const extension = extensions[contentType];
    if (!extension || !Number.isSafeInteger(byteSize) || byteSize < 1 || byteSize > 10*1024*1024)
      return json({success:false,message:"Dokumen harus berupa JPG, PNG, atau WEBP maksimal 10 MB."},400);
    return await db(env, async c => {
     const user = await getSessionUser(c,request);
     if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
     const limited = await userActionRateLimit(env,user.id,"creator-document-upload"); if (limited) return limited;
     const objectKey = "creator-verification/"+user.id+"/"+crypto.randomUUID()+"."+extension;
     const uploadUrl = await presignMedia(env,"PUT",objectKey,900,contentType);
     return json({success:true,data:{objectKey,uploadUrl,method:"PUT",headers:{"Content-Type":contentType},expiresIn:900}});
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Creator document upload URL failed",e); return json({success:false,message:"Tidak dapat menyiapkan unggahan dokumen."},503); }
  }
  if (path === "/api/v1/creator-verification" && request.method === "POST") {
   try {
    const body = await readRequestBody(request);
    const creatorName = typeof body.creatorName === "string" ? body.creatorName.trim() : "";
    const handle = typeof body.handle === "string" ? body.handle.trim().replace(/^@/,"") : "";
    const category = typeof body.category === "string" ? body.category.trim() : "";
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    const documentKeys = Array.isArray(body.documentKeys) ? body.documentKeys : [];
    if (creatorName.length<2 || creatorName.length>80 || handle.length<2 || handle.length>80 || category.length<2 || category.length>80 || reason.length<20 || reason.length>1000 || documentKeys.length<1 || documentKeys.length>3 || documentKeys.some(k=>typeof k!=="string"))
      return json({success:false,message:"Isi semua informasi dan lampirkan 1–3 bukti gambar yang valid."},400);
    return await db(env, async c => {
     const user = await getSessionUser(c,request);
     if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
     const limited = await userActionRateLimit(env,user.id,"creator-verification-submit"); if (limited) return limited;
     const prefix = "creator-verification/"+user.id+"/";
     for (const key of documentKeys as string[]) {
      const name = key.startsWith(prefix) ? key.slice(prefix.length) : "";
      if (!/^[0-9a-f-]{36}\.(jpg|png|webp)$/i.test(name)) return json({success:false,message:"Bukti dokumen tidak valid."},400);
      const headUrl = await presignMedia(env,"HEAD",key,300);
      const head = await fetch(headUrl,{method:"HEAD"});
      if (!head.ok) return json({success:false,message:"Ada dokumen yang belum berhasil diunggah. Coba unggah ulang."},400);
      const size = Number(head.headers.get("content-length") || 0);
      if (!Number.isSafeInteger(size) || size<1 || size>10*1024*1024) return json({success:false,message:"Ukuran dokumen tidak valid."},400);
     }
     const existing = await c.query('SELECT "status" FROM "CreatorVerificationRequest" WHERE "userId"=$1 LIMIT 1',[user.id]);
     if (existing.rows[0]?.status==="PENDING") return json({success:false,message:"Pengajuan sedang ditinjau."},409);
     if (existing.rows[0]?.status==="VERIFIED") return json({success:false,message:"Akun kreator sudah terverifikasi."},409);
     const id = crypto.randomUUID();
     const result = await c.query('INSERT INTO "CreatorVerificationRequest" ("id","userId","status","creatorName","handle","category","reason","documentKeys","submittedAt","reviewedAt","reviewedById","rejectionReason") VALUES ($1,$2,\'PENDING\',$3,$4,$5,$6,$7,NOW(),NULL,NULL,NULL) ON CONFLICT ("userId") DO UPDATE SET "status"=\'PENDING\',"creatorName"=EXCLUDED."creatorName","handle"=EXCLUDED."handle","category"=EXCLUDED."category","reason"=EXCLUDED."reason","documentKeys"=EXCLUDED."documentKeys","submittedAt"=NOW(),"reviewedAt"=NULL,"reviewedById"=NULL,"rejectionReason"=NULL RETURNING "id","status","creatorName","handle","category","reason","documentKeys","submittedAt"',
      [id,user.id,creatorName,handle,category,reason,documentKeys]);
     return json({success:true,data:result.rows[0],message:"Pengajuan berhasil dikirim."},201);
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Creator verification submit failed",e); return json({success:false,message:"Pengajuan verifikasi gagal disimpan."},503); }
  }
  if (path === "/api/v1/admin/creators/pending" && request.method === "GET") {
   try { return await db(env, async c => {
    const admin = await getAdminSessionUser(c,request);
    if (!admin) return json({success:false,message:"Akses khusus admin. Silakan login kembali."},401);
    const result = await c.query('SELECT r."id",r."creatorName",r."handle",r."category",r."reason",r."documentKeys",r."submittedAt",u."id" AS "userId",u."email",p."displayName" FROM "CreatorVerificationRequest" r JOIN "User" u ON u."id"=r."userId" LEFT JOIN "Profile" p ON p."userId"=u."id" WHERE r."status"=\'PENDING\' ORDER BY r."submittedAt" ASC LIMIT 100');
    const data = await Promise.all(result.rows.map(async row => {
      const documents = await Promise.all((row.documentKeys as string[]).map(async (objectKey:string) => ({objectKey,downloadUrl:await presignMedia(env,"GET",objectKey,300)})));
      return {id:row.id,creatorName:row.creatorName,handle:row.handle,category:row.category,reason:row.reason,submittedAt:row.submittedAt,user:{id:row.userId,email:row.email,displayName:row.displayName},documents};
    }));
    return json({success:true,data});
   }); } catch(e) { console.error("Admin creator queue failed",e); return json({success:false,message:"Antrean verifikasi kreator gagal dimuat."},503); }
  }
  const creatorReviewMatch = path.match(/^\/api\/v1\/admin\/creators\/([0-9a-f-]{36})\/review$/i);
  if (creatorReviewMatch && request.method === "POST") {
   try {
    const body = await readRequestBody(request);
    const status = body.status;
    const rejectionReason = typeof body.rejectionReason === "string" ? body.rejectionReason.trim().slice(0,1000) : "";
    if (status!=="VERIFIED" && status!=="REJECTED") return json({success:false,message:"Status review tidak valid."},400);
    if (status==="REJECTED" && rejectionReason.length<5) return json({success:false,message:"Alasan penolakan minimal 5 karakter."},400);
    return await db(env, async c => {
     const admin = await getAdminSessionUser(c,request);
     if (!admin) return json({success:false,message:"Akses khusus admin. Silakan login kembali."},401);
     const result = await c.query('UPDATE "CreatorVerificationRequest" SET "status"=$2,"rejectionReason"=$3,"reviewedAt"=NOW(),"reviewedById"=$4 WHERE "id"=$1 AND "status"=\'PENDING\' RETURNING "id","status","rejectionReason","reviewedAt"',[creatorReviewMatch[1],status,status==="REJECTED"?rejectionReason:null,admin.id]);
     if (!result.rows[0]) return json({success:false,message:"Pengajuan tidak ditemukan atau sudah ditinjau."},404);
     return json({success:true,data:result.rows[0]});
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Admin creator review failed",e); return json({success:false,message:"Keputusan verifikasi gagal disimpan."},503); }
  }
  const profileMatch = path.match(/^\/api\/v1\/users\/([0-9a-f-]{36})\/profile$/i);
  if (profileMatch && request.method === "GET") {
   try {
    return await db(env, async c => {
      const viewer = await getSessionUser(c,request);
      if (!viewer) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      const result = await c.query(`SELECT u."id",pr."displayName",pr."username",pr."isPrivate",pr."avatarUrl",(SELECT ma."id" FROM "MediaAsset" ma WHERE ma."ownerId"=u."id" AND ma."objectKey"=pr."avatarUrl" LIMIT 1) AS "avatarMediaId",pr."bio",pr."city",pr."province",(SELECT COUNT(*)::int FROM "Post" p WHERE p."authorId"=u."id") AS "postsCount",(SELECT COUNT(*)::int FROM "Follow" f WHERE f."followingId"=u."id") AS "followers",(SELECT COUNT(*)::int FROM "Follow" f WHERE f."followerId"=u."id") AS "followingCount",COALESCE(pp."verificationStatus"='VERIFIED',FALSE) AS "isVerified", EXISTS(SELECT 1 FROM "CreatorVerificationRequest" cv WHERE cv."userId"=u."id" AND cv."status"='VERIFIED') AS "creatorVerified", COALESCE((SELECT cv."status"::text FROM "CreatorVerificationRequest" cv WHERE cv."userId"=u."id" LIMIT 1),'NOT_STARTED') AS "creatorVerificationStatus" FROM "User" u LEFT JOIN "Profile" pr ON pr."userId"=u."id" LEFT JOIN "ProviderProfile" pp ON pp."userId"=u."id" WHERE u."id"=$1 AND u."status"='ACTIVE' AND u."role"<>'ADMIN' LIMIT 1`,[profileMatch[1]]);
      if (!result.rows[0]) return json({success:false,message:"Profil tidak ditemukan."},404);
      const targetProfile = result.rows[0];
      const blocked = await c.query('SELECT EXISTS(SELECT 1 FROM "UserBlock" WHERE ("blockerId"=$1 AND "blockedId"=$2) OR ("blockerId"=$2 AND "blockedId"=$1)) AS blocked',[viewer.id,profileMatch[1]]);
      if (blocked.rows[0]?.blocked) return json({success:false,message:"Profil tidak tersedia."},404);
      const follows = await c.query('SELECT EXISTS(SELECT 1 FROM "Follow" WHERE "followerId"=$1 AND "followingId"=$2) AS following',[viewer.id,profileMatch[1]]);
      if (targetProfile.isPrivate && viewer.id !== profileMatch[1] && !follows.rows[0]?.following) return json({success:false,message:"Akun ini privat. Ikuti akun untuk melihat profilnya."},403);
      return json({success:true,data:targetProfile});
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Profile lookup failed",e); return json({success:false,message:"Profil gagal dimuat."},503); }
  }
  if (path === "/api/v1/profile" && request.method === "PATCH") {
   try {
    const body = await readRequestBody(request);
    return await db(env, async c => {
      const viewer = await getSessionUser(c,request);
      if (!viewer) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      const limited = await userActionRateLimit(env, viewer.id, "profile-update"); if (limited) return limited;
      const current = await c.query('SELECT "displayName","avatarUrl","bio","city","province","username","isPrivate" FROM "Profile" WHERE "userId"=$1 LIMIT 1',[viewer.id]);
      if (!current.rows[0]) return json({success:false,message:"Profil tidak ditemukan."},404);
      const displayName = typeof body.displayName === "string" ? body.displayName.trim() : current.rows[0].displayName;
      const bio = typeof body.bio === "string" ? body.bio.trim() : current.rows[0].bio;
      let avatarUrl = typeof body.avatarUrl === "string" ? body.avatarUrl.trim() : current.rows[0].avatarUrl;
      const city = typeof body.city === "string" ? body.city.trim() : (current.rows[0].city || "");
      const province = typeof body.province === "string" ? body.province.trim() : (current.rows[0].province || "");
      const username = typeof body.username === "string" ? (body.username.trim().toLowerCase().replace(/^@/,"") || null) : (current.rows[0].username || null);
      const isPrivate = typeof body.isPrivate === "boolean" ? body.isPrivate : current.rows[0].isPrivate === true;
      if (username && !/^[a-z0-9_]{3,24}$/.test(username)) return json({success:false,message:"Username harus 3–24 karakter, hanya huruf kecil, angka, dan garis bawah."},400);
      if (username) {
        const taken = await c.query('SELECT 1 FROM "Profile" WHERE "username"=$1 AND "userId"<>$2 LIMIT 1',[username,viewer.id]);
        if (taken.rows[0]) return json({success:false,message:"Username sudah digunakan."},409);
      }
      if (city.length > 100 || province.length > 100) return json({success:false,message:"Kota dan provinsi maksimal 100 karakter."},400);
      if (displayName.length < 2 || displayName.length > 40) return json({success:false,message:"Nama harus 2–40 karakter."},400);
      if (typeof bio === "string" && bio.length > 1000) return json({success:false,message:"Bio maksimal 1.000 karakter."},400);
      const avatarMedia = body.avatarMedia && typeof body.avatarMedia === "object" ? body.avatarMedia as Record<string, unknown> : null;
if (avatarMedia) {
  const key = typeof avatarMedia.objectKey === "string" ? avatarMedia.objectKey : "";
  const type = typeof avatarMedia.contentType === "string" ? avatarMedia.contentType.toLowerCase() : "";
  const size = Number(avatarMedia.byteSize || 0);
  const imageExtensions: Record<string,string> = {"image/jpeg":"jpg","image/png":"png","image/webp":"webp","image/gif":"gif"};
  const extension = imageExtensions[type];
  const prefix = "users/" + viewer.id + "/";
  const filename = key.startsWith(prefix) ? key.slice(prefix.length) : "";
  if (!extension || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|gif)$/i.test(filename) || !filename.toLowerCase().endsWith("." + extension) || !Number.isSafeInteger(size) || size < 1 || size > 20*1024*1024) return json({success:false,message:"Foto profil tidak valid."},400);
  avatarUrl = key;
  await c.query('INSERT INTO "MediaAsset" ("id","ownerId","mediaType","objectKey","contentType","byteSize","sortOrder","createdAt") VALUES ($1,$2,\'IMAGE\',$3,$4,$5,0,NOW()) ON CONFLICT ("objectKey") DO NOTHING', [crypto.randomUUID(),viewer.id,key,type,size]);
} else if (avatarUrl && (!/^https:\/\//i.test(avatarUrl) || avatarUrl.length > 2000)) return json({success:false,message:"URL foto harus menggunakan HTTPS."},400);
      const result = await c.query('UPDATE "Profile" SET "displayName"=$2,"bio"=$3,"avatarUrl"=$4,"city"=$5,"province"=$6,"username"=$7,"isPrivate"=$8,"updatedAt"=NOW() WHERE "userId"=$1 RETURNING "userId","displayName","avatarUrl","bio","city","province","username","isPrivate"',[viewer.id,displayName,bio || null,avatarUrl || null,city || null,province || null,username,isPrivate]);
      const saved = result.rows[0];
      const media = await c.query('SELECT "id" FROM "MediaAsset" WHERE "ownerId"=$1 AND "objectKey"=$2 LIMIT 1', [viewer.id,saved.avatarUrl]);
      return json({success:true,data:{...saved,avatarMediaId:media.rows[0]?.id || null}});
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Profile update failed",e); return json({success:false,message:"Profil gagal disimpan."},503); }
  }
  const followMatch = path.match(/^\/api\/v1\/users\/([0-9a-f-]{36})\/follow$/i);
  if (followMatch && ["GET","POST","DELETE"].includes(request.method)) {
   try {
    return await db(env, async c => {
      const viewer = await getSessionUser(c,request);
      if (!viewer) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      if (request.method !== "GET") { const limited = await userActionRateLimit(env, viewer.id, "follow-change"); if (limited) return limited; }
      const targetId = followMatch[1];
      if (viewer.id === targetId) return json({success:false,message:"Kamu tidak bisa mengikuti akun sendiri."},400);
      const target = await c.query('SELECT "id" FROM "User" WHERE "id"=$1 AND "status"=\'ACTIVE\' AND "role"<>\'ADMIN\' LIMIT 1',[targetId]);
      if (!target.rows[0]) return json({success:false,message:"Akun tidak ditemukan."},404);
      const blockCheck = await c.query('SELECT EXISTS(SELECT 1 FROM "UserBlock" WHERE ("blockerId"=$1 AND "blockedId"=$2) OR ("blockerId"=$2 AND "blockedId"=$1)) AS blocked',[viewer.id,targetId]);
      if (blockCheck.rows[0]?.blocked) return json({success:false,message:"Interaksi tidak tersedia untuk akun ini."},403);
      if (request.method === "POST") {
        const created = await c.query('INSERT INTO "Follow" ("id","followerId","followingId","createdAt") VALUES ($1,$2,$3,NOW()) ON CONFLICT ("followerId","followingId") DO NOTHING RETURNING "id"',[crypto.randomUUID(),viewer.id,targetId]);
        if (created.rows[0]) await c.query('INSERT INTO "Notification" ("id","recipientId","actorId","type","entityId","message","createdAt") VALUES ($1,$2,$3,\'FOLLOW\',$4,$5,NOW())',[crypto.randomUUID(),targetId,viewer.id,targetId,(viewer.displayName || "Seseorang") + " mulai mengikuti kamu."]);
      } else if (request.method === "DELETE") {
        await c.query('DELETE FROM "Follow" WHERE "followerId"=$1 AND "followingId"=$2',[viewer.id,targetId]);
      }
      const result = await c.query('SELECT EXISTS(SELECT 1 FROM "Follow" WHERE "followerId"=$1 AND "followingId"=$2) AS following, (SELECT COUNT(*)::int FROM "Follow" WHERE "followingId"=$2) AS followers, (SELECT COUNT(*)::int FROM "Follow" WHERE "followerId"=$2) AS followingCount',[viewer.id,targetId]);
      return json({success:true,data:result.rows[0]});
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Follow operation failed",e); return json({success:false,message:"Tidak dapat memperbarui pengikut."},503); }
  }
  const relationMatch = path.match(/^\/api\/v1\/users\/([0-9a-f-]{36})\/relations$/i);
  if (relationMatch && request.method === "GET") {
   try {
    return await db(env, async c => {
      const viewer = await getSessionUser(c,request);
      if (!viewer) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      const targetId = relationMatch[1];
      const type = url.searchParams.get("type") === "following" ? "following" : "followers";
      const result = type === "followers"
        ? await c.query('SELECT u."id",p."displayName",p."avatarUrl",EXISTS(SELECT 1 FROM "Follow" mine WHERE mine."followerId"=$1 AND mine."followingId"=u."id") AS "following" FROM "Follow" f JOIN "User" u ON u."id"=f."followerId" JOIN "Profile" p ON p."userId"=u."id" WHERE f."followingId"=$2 AND u."status"=\'ACTIVE\' ORDER BY f."createdAt" DESC LIMIT 200',[viewer.id,targetId])
        : await c.query('SELECT u."id",p."displayName",p."avatarUrl",EXISTS(SELECT 1 FROM "Follow" mine WHERE mine."followerId"=$1 AND mine."followingId"=u."id") AS "following" FROM "Follow" f JOIN "User" u ON u."id"=f."followingId" JOIN "Profile" p ON p."userId"=u."id" WHERE f."followerId"=$2 AND u."status"=\'ACTIVE\' ORDER BY f."createdAt" DESC LIMIT 200',[viewer.id,targetId]);
      return json({success:true,count:result.rowCount,data:result.rows});
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("User relations request failed",e); return json({success:false,message:"Daftar pengikut gagal dimuat."},503); }
  }

  const blockMatch = path.match(/^\/api\/v1\/users\/([0-9a-f-]{36})\/block$/i);
  if (blockMatch && ["POST","DELETE"].includes(request.method)) {
   try {
    return await db(env, async c => {
      const viewer = await getSessionUser(c,request);
      if (!viewer) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      const targetId = blockMatch[1];
      if (viewer.id === targetId) return json({success:false,message:"Tidak bisa memblokir akun sendiri."},400);
      if (request.method === "POST") {
        await c.query('INSERT INTO "UserBlock" ("id","blockerId","blockedId","createdAt") VALUES ($1,$2,$3,NOW()) ON CONFLICT ("blockerId","blockedId") DO NOTHING',[crypto.randomUUID(),viewer.id,targetId]);
        await c.query('DELETE FROM "Follow" WHERE ("followerId"=$1 AND "followingId"=$2) OR ("followerId"=$2 AND "followingId"=$1)',[viewer.id,targetId]);
      } else {
        await c.query('DELETE FROM "UserBlock" WHERE "blockerId"=$1 AND "blockedId"=$2',[viewer.id,targetId]);
      }
      return json({success:true,data:{blocked:request.method==="POST"}});
    });
   } catch(e) { console.error("User block update failed",e); return json({success:false,message:"Pengaturan blokir gagal disimpan."},503); }
  }
  if (path === "/api/v1/users/blocked" && request.method === "GET") {
   try {
    return await db(env, async c => {
      const viewer = await getSessionUser(c,request);
      if (!viewer) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      const result = await c.query('SELECT u."id",pr."displayName",pr."username",pr."avatarUrl",b."createdAt" FROM "UserBlock" b JOIN "User" u ON u."id"=b."blockedId" LEFT JOIN "Profile" pr ON pr."userId"=u."id" WHERE b."blockerId"=$1 ORDER BY b."createdAt" DESC LIMIT 200',[viewer.id]);
      return json({success:true,count:result.rowCount,data:result.rows});
    });
   } catch(e) { console.error("Blocked users list failed",e); return json({success:false,message:"Daftar blokir gagal dimuat."},503); }
  }

  if (path === "/api/v1/media/upload-url" && request.method === "POST") {
   try {
    const body = await readRequestBody(request);
    const contentType = typeof body.contentType === "string" ? body.contentType.toLowerCase() : "";
    const mediaType = typeof body.mediaType === "string" ? body.mediaType.toUpperCase() : "";
    const byteSize = Number(body.byteSize || 0);
    const allowed = mediaType === "IMAGE" ? ["image/jpeg","image/png","image/webp","image/gif"] : mediaType === "VIDEO" ? ["video/mp4","video/quicktime"] : [];
    const maxBytes = mediaType === "VIDEO" ? 100*1024*1024 : 20*1024*1024;
    if (!allowed.includes(contentType) || !Number.isSafeInteger(byteSize) || byteSize < 1 || byteSize > maxBytes)
      return json({success:false,message:"Format atau ukuran file tidak didukung (foto maks. 20 MB, video maks. 100 MB)."},400);
    return await db(env, async c => {
      const user = await getSessionUser(c,request);
      if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      const limited = await userActionRateLimit(env, user.id, "media-upload-url"); if (limited) return limited;
      const extension = contentType.split("/")[1].replace("jpeg","jpg").replace("quicktime","mov");
      const objectKey = "users/"+user.id+"/"+crypto.randomUUID()+"."+extension;
      const uploadUrl = await presignMedia(env,"PUT",objectKey,900,contentType);
      return json({success:true,data:{objectKey,uploadUrl,method:"PUT",headers:{"Content-Type":contentType},expiresIn:900}});
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Media upload URL failed",e); return json({success:false,message:"Tidak dapat menyiapkan upload media."},503); }
  }
  const mediaUrlMatch = path.match(/^\/api\/v1\/media\/([0-9a-f-]{36})\/url$/i);
  if (mediaUrlMatch && request.method === "GET") {
   try {
    return await db(env, async c => {
      const user = await getSessionUser(c,request);
      if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      const limited = await userActionRateLimit(env, user.id, "media-url-read"); if (limited) return limited;
      const result = await c.query(`SELECT m."objectKey",m."contentType",m."mediaType",m."ownerId",p."audience" AS "postAudience",p."authorId" AS "postAuthor",s."audience" AS "storyAudience",s."userId" AS "storyAuthor",s."expiresAt" AS "storyExpires" FROM "MediaAsset" m LEFT JOIN "Post" p ON p."id"=m."postId" LEFT JOIN "Story" s ON s."id"=m."storyId" WHERE m."id"=$1 LIMIT 1`,[mediaUrlMatch[1]]);
      const media = result.rows[0];
      if (!media) return json({success:false,message:"Media tidak ditemukan."},404);
      let visible = media.ownerId === user.id;
      if (media.postAuthor) visible = visible || media.postAudience === "PUBLIC" || (media.postAudience === "FOLLOWERS" && !!(await c.query('SELECT 1 FROM "Follow" WHERE "followerId"=$1 AND "followingId"=$2',[user.id,media.postAuthor])).rows[0]);
      if (media.storyAuthor && new Date(media.storyExpires).getTime() > Date.now()) visible = visible || media.storyAudience === "PUBLIC" || (media.storyAudience === "FOLLOWERS" && !!(await c.query('SELECT 1 FROM "Follow" WHERE "followerId"=$1 AND "followingId"=$2',[user.id,media.storyAuthor])).rows[0]);
      if (!visible) return json({success:false,message:"Kamu tidak memiliki akses ke media ini."},403);
      const downloadUrl = await presignMedia(env,"GET",media.objectKey,900);
      return json({success:true,data:{downloadUrl,contentType:media.contentType,mediaType:media.mediaType,expiresIn:900}});
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Media download URL failed",e); return json({success:false,message:"Media gagal dimuat."},503); }
  }

  if (path === "/api/v1/posts" && request.method === "POST") {
   try {
    const body = await readRequestBody(request);
    const content = typeof body.content === "string" ? body.content.trim() : "";
    const audience = typeof body.audience === "string" ? body.audience : "PUBLIC";
    const media = Array.isArray(body.media) ? body.media : [];
    const taggedUserIds = Array.isArray(body.taggedUserIds) ? [...new Set(body.taggedUserIds.filter((id): id is string => typeof id === "string"))] : [];
    const locationName = typeof body.locationName === "string" ? body.locationName.trim().slice(0,200) : null;
    const latitude = typeof body.latitude === "number" ? body.latitude : null;
    const longitude = typeof body.longitude === "number" ? body.longitude : null;
    if ((!content && media.length === 0) || content.length > MAX_POST_CONTENT_LENGTH || media.length > 10 || taggedUserIds.length > 10) return json({success:false,message:"Isi postingan atau media wajib diisi (maksimal 10 file dan 10 tag)."},400);
    if (!["PUBLIC","FOLLOWERS","PRIVATE"].includes(audience)) return json({success:false,message:"Pilihan privasi tidak valid."},400);
    if ((latitude === null) !== (longitude === null) || (latitude !== null && (Math.abs(latitude)>90 || Math.abs(longitude!)>180))) return json({success:false,message:"Koordinat lokasi tidak valid."},400);
    return await db(env, async c => {
      const user = await getSessionUser(c,request);
      if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      const limited = await userActionRateLimit(env, user.id, "post-create"); if (limited) return limited;
      for (const item of media) {
        if (!isValidMediaItem(item,user.id)) return json({success:false,message:"Data media tidak valid (format atau ukuran file tidak sesuai)."},400);
      }
      if (taggedUserIds.length) {
        const validTags = await c.query(`SELECT "id" FROM "User" WHERE "id"=ANY($1::uuid[]) AND "status"='ACTIVE' AND "role"<>'ADMIN'`,[taggedUserIds]);
        if (validTags.rowCount !== taggedUserIds.length) return json({success:false,message:"Salah satu akun yang ditandai tidak tersedia."},400);
        const blockedTags = await c.query('SELECT 1 FROM "UserBlock" WHERE ("blockerId"=$1 AND "blockedId"=ANY($2::uuid[])) OR ("blockedId"=$1 AND "blockerId"=ANY($2::uuid[])) LIMIT 1',[user.id,taggedUserIds]);
        if (blockedTags.rows[0]) return json({success:false,message:"Tidak dapat menandai akun yang diblokir."},403);
      }
      const id = crypto.randomUUID();
      await c.query("BEGIN");
      try {
        const result = await c.query('INSERT INTO "Post" ("id","authorId","content","audience","locationName","latitude","longitude","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,NOW(),NOW()) RETURNING "id","authorId","content","audience","locationName","latitude","longitude","createdAt"',[id,user.id,content,audience,locationName,latitude,longitude]);
        for (let i=0;i<media.length;i++) {
          const item=media[i];
          await c.query('INSERT INTO "MediaAsset" ("id","ownerId","postId","mediaType","objectKey","contentType","byteSize","sortOrder","createdAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())',[crypto.randomUUID(),user.id,id,item.mediaType,item.objectKey,item.contentType,Number(item.byteSize),i]);
        }
        for (const taggedId of taggedUserIds) {
          await c.query('INSERT INTO "PostTag" ("id","postId","userId","taggedById","createdAt") VALUES ($1,$2,$3,$4,NOW()) ON CONFLICT ("postId","userId") DO NOTHING',[crypto.randomUUID(),id,taggedId,user.id]);
        }
        await c.query("COMMIT");
        return json({success:true,data:{...result.rows[0],authorName:user.displayName,authorAvatar:user.avatarUrl}},201);
      } catch(e) { await c.query("ROLLBACK"); throw e; }
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Create post failed",e); return json({success:false,message:"Postingan gagal disimpan. Coba lagi."},503); }
  }
  const taggedMatch = path.match(/^\/api\/v1\/users\/([0-9a-f-]{36})\/tagged$/i);
  if (taggedMatch && request.method === "GET") {
   try {
    return await db(env, async c => {
      const viewer = await getSessionUser(c,request);
      if (!viewer) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      const targetId = taggedMatch[1];
      const access = await c.query('SELECT COALESCE("isPrivate",FALSE) AS private FROM "Profile" WHERE "userId"=$1',[targetId]);
      const follows = await c.query('SELECT EXISTS(SELECT 1 FROM "Follow" WHERE "followerId"=$1 AND "followingId"=$2) AS following',[viewer.id,targetId]);
      if (access.rows[0]?.private && viewer.id!==targetId && !follows.rows[0]?.following) return json({success:false,message:"Akun ini privat."},403);
      const result = await c.query(`SELECT p."id",p."authorId",p."content",p."audience",p."createdAt",pr."displayName" AS "authorName",
        (SELECT COALESCE(json_agg(json_build_object('id',ma."id",'mediaType',ma."mediaType",'contentType',ma."contentType") ORDER BY ma."sortOrder"),'[]'::json) FROM "MediaAsset" ma WHERE ma."postId"=p."id") AS "media"
        FROM "PostTag" t JOIN "Post" p ON p."id"=t."postId" JOIN "Profile" pr ON pr."userId"=p."authorId"
        WHERE t."userId"=$1 AND (p."audience"='PUBLIC' OR p."authorId"=$2 OR (p."audience"='FOLLOWERS' AND EXISTS(SELECT 1 FROM "Follow" f WHERE f."followerId"=$2 AND f."followingId"=p."authorId")))
        AND NOT EXISTS(SELECT 1 FROM "UserBlock" b WHERE (b."blockerId"=$2 AND b."blockedId"=p."authorId") OR (b."blockerId"=p."authorId" AND b."blockedId"=$2))
        ORDER BY p."createdAt" DESC LIMIT 100`,[targetId,viewer.id]);
      return json({success:true,count:result.rowCount,data:result.rows});
    });
   } catch(e) { console.error("Tagged posts failed",e); return json({success:false,message:"Konten yang menandai kamu gagal dimuat."},503); }
  }

  if (path === "/api/v1/users/search" && request.method === "GET") {
   try {
    return await db(env, async c => {
      const user = await getSessionUser(c,request);
      if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      const limited = await userActionRateLimit(env, user.id, "user-search"); if (limited) return limited;
      const query = (url.searchParams.get("q") || "").trim();
      if (query.length < 2 || query.length > 60) return json({success:true,count:0,data:[]});
      const result = await c.query(`SELECT u."id",p."displayName",p."username",p."avatarUrl" FROM "User" u JOIN "Profile" p ON p."userId"=u."id" WHERE u."status"='ACTIVE' AND u."role"<>'ADMIN' AND u."id"<>$1 AND (p."displayName" ILIKE $2 OR COALESCE(p."username",'') ILIKE $2) AND NOT EXISTS(SELECT 1 FROM "UserBlock" b WHERE (b."blockerId"=$1 AND b."blockedId"=u."id") OR (b."blockedId"=$1 AND b."blockerId"=u."id")) ORDER BY p."displayName" ASC LIMIT 20`,[user.id,'%' + query + '%']);
      return json({success:true,count:result.rowCount,data:result.rows});
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("User search failed",e); return json({success:false,message:"Pencarian pengguna gagal."},503); }
  }
  // Direct chat endpoints are participant-scoped; keep this check before message access.
  if (path === "/api/v1/conversations" && ["GET","POST"].includes(request.method)) {
   try {
    return await db(env, async c => {
      const user = await getSessionUser(c,request);
      if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      if (request.method === "POST") {
        const body = await readRequestBody(request);
        const limited = await userActionRateLimit(env, user.id, "conversation-create"); if (limited) return limited;
        const recipientId = typeof body.recipientId === "string" ? body.recipientId : "";
        if (!/^[0-9a-f-]{36}$/i.test(recipientId) || recipientId === user.id) return json({success:false,message:"Pengguna tujuan tidak valid."},400);
        const target = await c.query('SELECT "id" FROM "User" WHERE "id"=$1 AND "status"=\'ACTIVE\' AND "role"<>\'ADMIN\' LIMIT 1',[recipientId]);
        if (!target.rows[0]) return json({success:false,message:"Pengguna tidak ditemukan."},404);
        const mutual = await c.query('SELECT EXISTS (SELECT 1 FROM "Follow" WHERE "followerId"=$1 AND "followingId"=$2) AS "aFollowsB", EXISTS (SELECT 1 FROM "Follow" WHERE "followerId"=$2 AND "followingId"=$1) AS "bFollowsA"',[user.id,recipientId]);
        if (mutual.rows[0]?.aFollowsB !== true || mutual.rows[0]?.bFollowsA !== true)
          return json({success:false,message:"Chat pribadi hanya tersedia jika kalian sudah saling mengikuti."},403);
        const directKey = [user.id,recipientId].sort().join(":");
        const inserted = await c.query('INSERT INTO "Conversation" ("id","directKey","createdAt") VALUES ($1,$2,NOW()) ON CONFLICT ("directKey") DO NOTHING RETURNING "id"',[crypto.randomUUID(),directKey]);
        let conversationId = inserted.rows[0]?.id;
        if (!conversationId) {
          const existing = await c.query('SELECT "id" FROM "Conversation" WHERE "directKey"=$1 LIMIT 1',[directKey]);
          conversationId = existing.rows[0]?.id;
        }
        if (!conversationId) throw new Error("Conversation could not be created");
        await c.query('INSERT INTO "ConversationParticipant" ("id","conversationId","userId") VALUES ($1,$2,$3),($4,$2,$5) ON CONFLICT ("conversationId","userId") DO NOTHING',[crypto.randomUUID(),conversationId,user.id,crypto.randomUUID(),recipientId]);
        return json({success:true,data:{id:conversationId,recipientId}},201);
      }
      const result = await c.query('SELECT cv."id",peer."id" AS "userId",pr."displayName",pr."avatarUrl",lm."body" AS "lastMessage",lm."createdAt" AS "lastMessageAt",(SELECT COUNT(*)::int FROM "Message" um WHERE um."conversationId"=cv."id" AND um."senderId"<>$1 AND um."readAt" IS NULL) AS "unreadCount" FROM "ConversationParticipant" mine JOIN "Conversation" cv ON cv."id"=mine."conversationId" JOIN "ConversationParticipant" other ON other."conversationId"=cv."id" AND other."userId"<>$1 JOIN "User" peer ON peer."id"=other."userId" AND peer."status"=\'ACTIVE\' LEFT JOIN "Profile" pr ON pr."userId"=peer."id" LEFT JOIN LATERAL (SELECT m."body",m."createdAt" FROM "Message" m WHERE m."conversationId"=cv."id" ORDER BY m."createdAt" DESC LIMIT 1) lm ON TRUE WHERE mine."userId"=$1 AND EXISTS (SELECT 1 FROM "Follow" f1 WHERE f1."followerId"=$1 AND f1."followingId"=peer."id") AND EXISTS (SELECT 1 FROM "Follow" f2 WHERE f2."followerId"=peer."id" AND f2."followingId"=$1) ORDER BY COALESCE(lm."createdAt",cv."createdAt") DESC LIMIT 100',[user.id]);
      return json({success:true,count:result.rowCount,data:result.rows});
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Conversations request failed",e); return json({success:false,message:"Percakapan gagal dimuat."},503); }
  }
  const messageMatch = path.match(/^\/api\/v1\/conversations\/([0-9a-f-]{36})\/(messages|read)$/i);
  if (messageMatch && ["GET","POST"].includes(request.method)) {
   try {
    return await db(env, async c => {
      const user = await getSessionUser(c,request);
      if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      const conversationId = messageMatch[1], action = messageMatch[2].toLowerCase();
      const membership = await c.query('SELECT 1 FROM "ConversationParticipant" WHERE "conversationId"=$1 AND "userId"=$2 LIMIT 1',[conversationId,user.id]);
      if (!membership.rows[0]) return json({success:false,message:"Percakapan tidak ditemukan."},404);
      const peer = await c.query('SELECT other."userId" FROM "ConversationParticipant" other WHERE other."conversationId"=$1 AND other."userId"<>$2 LIMIT 1',[conversationId,user.id]);
      if (!peer.rows[0]) return json({success:false,message:"Percakapan tidak ditemukan."},404);
      const mutual = await c.query('SELECT EXISTS (SELECT 1 FROM "Follow" WHERE "followerId"=$1 AND "followingId"=$2) AS "aFollowsB", EXISTS (SELECT 1 FROM "Follow" WHERE "followerId"=$2 AND "followingId"=$1) AS "bFollowsA"',[user.id,peer.rows[0].userId]);
      if (mutual.rows[0]?.aFollowsB !== true || mutual.rows[0]?.bFollowsA !== true)
        return json({success:false,message:"Chat dinonaktifkan karena kalian tidak lagi saling mengikuti."},403);
      if (action === "read") {
        if (request.method !== "POST") return json({success:false,message:"Method not allowed"},405);
        await c.query('UPDATE "Message" SET "readAt"=NOW() WHERE "conversationId"=$1 AND "senderId"<>$2 AND "readAt" IS NULL',[conversationId,user.id]);
        await c.query('UPDATE "Notification" SET "readAt"=NOW() WHERE "recipientId"=$1 AND "type"=\'MESSAGE\' AND "entityId"=$2 AND "readAt" IS NULL',[user.id,conversationId]);
        return json({success:true,data:{conversationId,read:true}});
      }
      if (request.method === "GET") {
        const result = await c.query('SELECT m."id",m."senderId",m."body",m."createdAt",m."readAt",p."displayName" AS "senderName",p."avatarUrl" AS "senderAvatar" FROM "Message" m LEFT JOIN "Profile" p ON p."userId"=m."senderId" WHERE m."conversationId"=$1 ORDER BY m."createdAt" ASC LIMIT 200',[conversationId]);
        return json({success:true,count:result.rowCount,data:result.rows});
      }
      const body = await readRequestBody(request), content = typeof body.content === "string" ? body.content.trim() : "";
      const limited = await userActionRateLimit(env, user.id, "message-send"); if (limited) return limited;
      if (!content || content.length > 5000) return json({success:false,message:"Pesan wajib diisi (maksimal 5.000 karakter)."},400);
      const inserted = await c.query('INSERT INTO "Message" ("id","conversationId","senderId","body","createdAt") VALUES ($1,$2,$3,$4,NOW()) RETURNING "id","conversationId","senderId","body","createdAt","readAt"',[crypto.randomUUID(),conversationId,user.id,content]);
      const peers = await c.query('SELECT "userId" FROM "ConversationParticipant" WHERE "conversationId"=$1 AND "userId"<>$2',[conversationId,user.id]);
      for (const peer of peers.rows) {
        await c.query('INSERT INTO "Notification" ("id","recipientId","actorId","type","entityId","message","createdAt") VALUES ($1,$2,$3,\'MESSAGE\',$4,$5,NOW())',[crypto.randomUUID(),peer.userId,user.id,conversationId,(user.displayName || "Pengguna") + ": " + content.slice(0,400)]);
      }
      return json({success:true,data:{...inserted.rows[0],senderName:user.displayName,senderAvatar:user.avatarUrl}},201);
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Messages request failed",e); return json({success:false,message:"Pesan gagal diproses."},503); }
  }
  if (path === "/api/v1/notifications" && ["GET","POST"].includes(request.method)) {
   try {
    return await db(env, async c => {
      const user = await getSessionUser(c,request);
      if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      if (request.method === "POST") { const limited = await userActionRateLimit(env, user.id, "notification-mark-read"); if (limited) return limited; }
      if (request.method === "POST") {
        await c.query('UPDATE "Notification" SET "readAt"=NOW() WHERE "recipientId"=$1 AND "readAt" IS NULL',[user.id]);
        return json({success:true,data:{markedRead:true}});
      }
      const result = await c.query('SELECT n."id",n."type",n."entityId",n."message",n."createdAt",n."readAt",p."displayName" AS "actorName",p."avatarUrl" AS "actorAvatar" FROM "Notification" n LEFT JOIN "Profile" p ON p."userId"=n."actorId" WHERE n."recipientId"=$1 ORDER BY n."createdAt" DESC LIMIT 100',[user.id]);
      const unread = await c.query('SELECT COUNT(*)::int AS count FROM "Notification" WHERE "recipientId"=$1 AND "readAt" IS NULL',[user.id]);
      return json({success:true,count:result.rowCount,unreadCount:unread.rows[0]?.count || 0,data:result.rows});
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Notifications request failed",e); return json({success:false,message:"Notifikasi gagal dimuat."},503); }
  }
  if (path === "/api/v1/stories/archive" && request.method === "GET") {
   try {
    return await db(env, async c => {
      const user = await getSessionUser(c,request);
      if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      const result = await c.query('SELECT s."id",s."content",s."audience",s."createdAt",s."expiresAt",(SELECT COALESCE(json_agg(json_build_object(\'id\',ma."id",\'mediaType\',ma."mediaType",\'contentType\',ma."contentType") ORDER BY ma."sortOrder"),\'[]\'::json) FROM "MediaAsset" ma WHERE ma."storyId"=s."id") AS "media" FROM "Story" s WHERE s."userId"=$1 ORDER BY s."createdAt" DESC LIMIT 100',[user.id]);
      return json({success:true,count:result.rowCount,data:result.rows});
    });
   } catch(e) { console.error("Story archive failed",e); return json({success:false,message:"Arsip story gagal dimuat."},503); }
  }

  if (path === "/api/v1/stories" && ["GET","POST"].includes(request.method)) {
   try {
    return await db(env, async c => {
      const user = await getSessionUser(c,request);
      if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      if (request.method === "POST") {
        const body = await readRequestBody(request);
        const content = typeof body.content === "string" ? body.content.trim() : "";
        const limited = await userActionRateLimit(env, user.id, "story-create"); if (limited) return limited;
        const audience = typeof body.audience === "string" ? body.audience.toUpperCase() : "PUBLIC";
        const media = Array.isArray(body.media) ? body.media : [];
        const locationName = typeof body.locationName === "string" ? body.locationName.trim().slice(0,200) : null;
        const latitude = typeof body.latitude === "number" ? body.latitude : null;
        const longitude = typeof body.longitude === "number" ? body.longitude : null;
        if ((!content && media.length === 0) || content.length > 500 || media.length > 10) return json({success:false,message:"Story harus berisi teks atau media (maksimal 10 file)."},400);
        if (!["PUBLIC","FOLLOWERS"].includes(audience)) return json({success:false,message:"Pilihan privasi story tidak valid."},400);
        if ((latitude === null) !== (longitude === null) || (latitude !== null && (Math.abs(latitude)>90 || Math.abs(longitude!)>180))) return json({success:false,message:"Koordinat lokasi tidak valid."},400);
        for (const item of media) {
          if (!isValidMediaItem(item,user.id)) return json({success:false,message:"Data media tidak valid (format atau ukuran file tidak sesuai)."},400);
        }
        const id = crypto.randomUUID();
        await c.query("BEGIN");
        try {
          const result = await c.query('INSERT INTO "Story" ("id","userId","content","audience","locationName","latitude","longitude","createdAt","expiresAt") VALUES ($1,$2,$3,$4,$5,$6,$7,NOW(),NOW()+INTERVAL \'24 hours\') RETURNING "id","userId","content","audience","locationName","latitude","longitude","createdAt","expiresAt"',[id,user.id,content,audience,locationName,latitude,longitude]);
          for (let i=0;i<media.length;i++) {
            const item=media[i];
            await c.query('INSERT INTO "MediaAsset" ("id","ownerId","storyId","mediaType","objectKey","contentType","byteSize","sortOrder","createdAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())',[crypto.randomUUID(),user.id,id,item.mediaType,item.objectKey,item.contentType,Number(item.byteSize),i]);
          }
          await c.query("COMMIT");
          return json({success:true,data:{...result.rows[0],authorName:user.displayName,authorAvatar:user.avatarUrl}},201);
        } catch(e) { await c.query("ROLLBACK"); throw e; }
      }
      const result = await c.query('SELECT s."id",s."userId",s."content",s."audience",s."createdAt",s."expiresAt",s."locationName",(SELECT COALESCE(json_agg(json_build_object(\'id\',ma."id",\'mediaType\',ma."mediaType",\'contentType\',ma."contentType\') ORDER BY ma."sortOrder"),\'[]\'::json) FROM "MediaAsset" ma WHERE ma."storyId"=s."id") AS "media",p."displayName" AS "authorName",p."avatarUrl" AS "authorAvatar" FROM "Story" s JOIN "User" u ON u."id"=s."userId" LEFT JOIN "Profile" p ON p."userId"=s."userId" WHERE s."expiresAt">NOW() AND u."status"=\'ACTIVE\' AND (s."audience"=\'PUBLIC\' OR s."userId"=$1 OR (s."audience"=\'FOLLOWERS\' AND EXISTS (SELECT 1 FROM "Follow" f WHERE f."followerId"=$1 AND f."followingId"=s."userId"))) ORDER BY s."createdAt" DESC LIMIT 100',[user.id]);
      return json({success:true,count:result.rowCount,data:result.rows});
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Stories request failed",e); return json({success:false,message:"Story gagal diproses."},503); }
  }
  const postInteractionMatch = path.match(/^\/api\/v1\/posts\/([0-9a-f-]{36})\/(like|comments)$/i);
  if (postInteractionMatch && ["GET","POST","DELETE"].includes(request.method)) {
   try {
    return await db(env, async c => {
      const user = await getSessionUser(c,request);
      if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      const postId = postInteractionMatch[1], action = postInteractionMatch[2].toLowerCase();
      const visible = await c.query('SELECT p."id",p."authorId" FROM "Post" p JOIN "User" u ON u."id"=p."authorId" WHERE p."id"=$1 AND u."status"=\'ACTIVE\' AND (p."audience"=\'PUBLIC\' OR p."authorId"=$2 OR (p."audience"=\'FOLLOWERS\' AND EXISTS (SELECT 1 FROM "Follow" f WHERE f."followerId"=$2 AND f."followingId"=p."authorId"))) LIMIT 1',[postId,user.id]);
      if (!visible.rows[0]) return json({success:false,message:"Postingan tidak ditemukan atau tidak dapat diakses."},404);
      if (request.method !== "GET") { const limited = await userActionRateLimit(env, user.id, "post-interaction"); if (limited) return limited; }
      if (action === "like") {
        if (request.method === "GET") {
          const state = await c.query('SELECT EXISTS(SELECT 1 FROM "PostLike" WHERE "postId"=$1 AND "userId"=$2) AS "likedByMe",(SELECT COUNT(*)::int FROM "PostLike" WHERE "postId"=$1) AS "likesCount"',[postId,user.id]);
          return json({success:true,data:state.rows[0]});
        }
        if (request.method === "POST") {
          const liked = await c.query('INSERT INTO "PostLike" ("id","postId","userId","createdAt") VALUES ($1,$2,$3,NOW()) ON CONFLICT ("postId","userId") DO NOTHING RETURNING "id"',[crypto.randomUUID(),postId,user.id]);
          if (liked.rows[0] && visible.rows[0].authorId !== user.id) await c.query('INSERT INTO "Notification" ("id","recipientId","actorId","type","entityId","message","createdAt") VALUES ($1,$2,$3,\'LIKE\',$4,$5,NOW())',[crypto.randomUUID(),visible.rows[0].authorId,user.id,postId,(user.displayName || "Seseorang") + " menyukai postinganmu."]);
        }
        else await c.query('DELETE FROM "PostLike" WHERE "postId"=$1 AND "userId"=$2',[postId,user.id]);
        const state = await c.query('SELECT EXISTS(SELECT 1 FROM "PostLike" WHERE "postId"=$1 AND "userId"=$2) AS "likedByMe",(SELECT COUNT(*)::int FROM "PostLike" WHERE "postId"=$1) AS "likesCount"',[postId,user.id]);
        return json({success:true,data:state.rows[0]});
      }
      if (request.method === "GET") {
        const comments = await c.query('SELECT cm."id",cm."content",cm."createdAt",cm."userId",pr."displayName" AS "authorName",pr."avatarUrl" AS "authorAvatar" FROM "PostComment" cm LEFT JOIN "Profile" pr ON pr."userId"=cm."userId" WHERE cm."postId"=$1 ORDER BY cm."createdAt" ASC LIMIT 100',[postId]);
        return json({success:true,count:comments.rowCount,data:comments.rows});
      }
      if (request.method !== "POST") return json({success:false,message:"Method not allowed"},405);
      const body = await readRequestBody(request), content = typeof body.content === "string" ? body.content.trim() : "";
      if (!content || content.length > 1000) return json({success:false,message:"Komentar wajib diisi (maksimal 1.000 karakter)."},400);
      const inserted = await c.query('INSERT INTO "PostComment" ("id","postId","userId","content","createdAt") VALUES ($1,$2,$3,$4,NOW()) RETURNING "id","postId","userId","content","createdAt"',[crypto.randomUUID(),postId,user.id,content]);
      if (visible.rows[0].authorId !== user.id) await c.query('INSERT INTO "Notification" ("id","recipientId","actorId","type","entityId","message","createdAt") VALUES ($1,$2,$3,\'COMMENT\',$4,$5,NOW())',[crypto.randomUUID(),visible.rows[0].authorId,user.id,postId,(user.displayName || "Seseorang") + " mengomentari postinganmu."]);
      return json({success:true,data:{...inserted.rows[0],authorName:user.displayName,authorAvatar:user.avatarUrl}},201);
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Post interaction failed",e); return json({success:false,message:"Interaksi postingan gagal diproses."},503); }
  }

  if (path === "/api/v1/posts" && request.method === "GET") {
   try {
    return await db(env, async c => {
      const user = await getSessionUser(c,request);
      if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 30), 1), 50);
      const authorId = url.searchParams.get("authorId") || null;
      const followingOnly = url.searchParams.get("following") === "true";
      const publicOnly = url.searchParams.get("publicOnly") === "true";
      const result = await c.query(
        `SELECT p."id", p."authorId", p."content", p."audience", p."createdAt",
          pr."displayName" AS "authorName", pr."avatarUrl" AS "authorAvatar", EXISTS(SELECT 1 FROM "CreatorVerificationRequest" cv WHERE cv."userId"=p."authorId" AND cv."status"='VERIFIED') AS "authorVerified",
          (SELECT COUNT(*)::int FROM "PostLike" l WHERE l."postId" = p."id") AS "likesCount",
          (SELECT COUNT(*)::int FROM "PostComment" cm WHERE cm."postId" = p."id") AS "commentsCount",
          EXISTS(SELECT 1 FROM "PostLike" ml WHERE ml."postId" = p."id" AND ml."userId" = $1) AS "likedByMe",
          p."locationName",
          (SELECT COALESCE(json_agg(json_build_object('id', ma."id", 'mediaType', ma."mediaType", 'contentType', ma."contentType") ORDER BY ma."sortOrder"), '[]'::json)
            FROM "MediaAsset" ma WHERE ma."postId" = p."id") AS "media"
         FROM "Post" p
         JOIN "User" u ON u."id" = p."authorId"
         LEFT JOIN "Profile" pr ON pr."userId" = p."authorId"
         WHERE u."status" = 'ACTIVE'
           AND ($3::uuid IS NULL OR p."authorId" = $3::uuid)
           AND ($4::boolean = false OR EXISTS (SELECT 1 FROM "Follow" f WHERE f."followerId" = $1 AND f."followingId" = p."authorId"))
           AND ($5::boolean = false OR p."audience" = 'PUBLIC')
           AND (p."audience" = 'PUBLIC' OR p."authorId" = $1 OR (p."audience" = 'FOLLOWERS' AND EXISTS (SELECT 1 FROM "Follow" f WHERE f."followerId" = $1 AND f."followingId" = p."authorId")))
           AND (COALESCE(pr."isPrivate",FALSE)=FALSE OR p."authorId"=$1 OR EXISTS (SELECT 1 FROM "Follow" f WHERE f."followerId"=$1 AND f."followingId"=p."authorId"))
           AND NOT EXISTS (SELECT 1 FROM "UserBlock" b WHERE (b."blockerId"=$1 AND b."blockedId"=p."authorId") OR (b."blockerId"=p."authorId" AND b."blockedId"=$1))
         ORDER BY p."createdAt" DESC LIMIT $2`,
        [user.id, limit, authorId, followingOnly, publicOnly],
      );
      return json({success:true,count:result.rowCount,data:result.rows});
    });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Load posts failed",e); return json({success:false,message:"Feed gagal dimuat."},503); }
  }
  if (path === "/api/v1/provider/services" && ["GET","POST"].includes(request.method)) {
    try {
      return await db(env, async c => {
        const user = await getSessionUser(c, request);
        if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
        if (user.role !== "PROVIDER") return json({success:false,message:"Akun provider diperlukan."},403);
        const provider = await c.query('SELECT "id","verificationStatus" FROM "ProviderProfile" WHERE "userId"=$1 LIMIT 1',[user.id]);
        if (!provider.rows[0]) return json({success:false,message:"Profil provider belum tersedia."},404);
        if (request.method === "GET") {
          const result = await c.query(
            'SELECT s."id",s."title",s."description",s."mode",s."priceAmount",s."currency",s."priceUnit",s."durationMinutes",s."city",s."province",s."isPublished",s."createdAt",c."name" AS "categoryName",c."slug" AS "categorySlug",COALESCE(cr."isActive",FALSE) AS "commissionActive" FROM "Service" s JOIN "Category" c ON c."id"=s."categoryId" LEFT JOIN "CommissionRule" cr ON cr."categoryId"=c."id" WHERE s."providerId"=$1 ORDER BY s."createdAt" DESC LIMIT 100',
            [provider.rows[0].id],
          );
          return json({success:true,count:result.rowCount,data:result.rows,verificationStatus:provider.rows[0].verificationStatus});
        }
        const limited = await userActionRateLimit(env, user.id, "provider-service-create"); if (limited) return limited;
        const body = await readRequestBody(request);
        const title = typeof body.title === "string" ? body.title.trim() : "";
        const description = typeof body.description === "string" ? body.description.trim() : "";
        const categoryId = typeof body.categoryId === "string" ? body.categoryId : "";
        const mode = typeof body.mode === "string" ? body.mode.toUpperCase() : "";
        const priceUnit = typeof body.priceUnit === "string" ? body.priceUnit.toUpperCase() : "";
        const priceAmount = Number(body.priceAmount);
        const durationMinutes = body.durationMinutes == null ? null : Number(body.durationMinutes);
        const city = typeof body.city === "string" ? body.city.trim().slice(0,80) : null;
        const province = typeof body.province === "string" ? body.province.trim().slice(0,80) : null;
        if (title.length < 5 || title.length > 100 || description.length < 20 || description.length > 5000 ||
            !/^[0-9a-f-]{36}$/i.test(categoryId) || !["ONLINE","OFFLINE","BOTH"].includes(mode) ||
            !["HOUR","SESSION","DAY","FIXED"].includes(priceUnit) || !Number.isSafeInteger(priceAmount) ||
            priceAmount < 1000 || priceAmount > 1000000000 ||
            (durationMinutes !== null && (!Number.isInteger(durationMinutes) || durationMinutes < 15 || durationMinutes > 1440))) {
          return json({success:false,message:"Periksa judul, deskripsi, kategori, mode, harga, dan durasi layanan."},400);
        }
        const category = await c.query('SELECT "id" FROM "Category" WHERE "id"=$1 AND "isActive"=TRUE LIMIT 1',[categoryId]);
        if (!category.rows[0]) return json({success:false,message:"Kategori layanan tidak tersedia."},400);
        const id = crypto.randomUUID();
        const result = await c.query(
          'INSERT INTO "Service" ("id","providerId","categoryId","title","description","mode","priceAmount","currency","priceUnit","durationMinutes","city","province","isPublished","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,\'IDR\',$8,$9,$10,$11,FALSE,NOW(),NOW()) RETURNING "id","title","description","mode","priceAmount","currency","priceUnit","durationMinutes","city","province","isPublished","createdAt"',
          [id,provider.rows[0].id,categoryId,title,description,mode,priceAmount,priceUnit,durationMinutes,city,province],
        );
        return json({success:true,message:"Layanan disimpan sebagai draft. Publikasi memerlukan verifikasi provider dan aturan komisi kategori aktif.",data:result.rows[0]},201);
      });
    } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Provider services request failed",e); return json({success:false,message:"Layanan provider gagal diproses."},503); }
  }
  const providerServiceMatch = path.match(/^\/api\/v1\/provider\/services\/([0-9a-f-]{36})$/i);
  if (providerServiceMatch && request.method === "PATCH") {
    try {
      return await db(env, async c => {
        const user = await getSessionUser(c, request);
        if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
        if (user.role !== "PROVIDER") return json({success:false,message:"Akun provider diperlukan."},403);
        const body = await readRequestBody(request);
        if (typeof body.isPublished !== "boolean") return json({success:false,message:"Status publikasi tidak valid."},400);
        const provider = await c.query('SELECT "id","verificationStatus" FROM "ProviderProfile" WHERE "userId"=$1 LIMIT 1',[user.id]);
        if (!provider.rows[0]) return json({success:false,message:"Profil provider belum tersedia."},404);
        const service = await c.query('SELECT "id","categoryId" FROM "Service" WHERE "id"=$1 AND "providerId"=$2 LIMIT 1',[providerServiceMatch[1],provider.rows[0].id]);
        if (!service.rows[0]) return json({success:false,message:"Layanan tidak ditemukan."},404);
        if (body.isPublished === true) {
          if (provider.rows[0].verificationStatus !== "VERIFIED") return json({success:false,message:"Provider harus terverifikasi sebelum layanan dipublikasikan."},403);
          const commission = await c.query('SELECT 1 FROM "CommissionRule" WHERE "categoryId"=$1 AND "isActive"=TRUE LIMIT 1',[service.rows[0].categoryId]);
          if (!commission.rows[0]) return json({success:false,message:"Aturan komisi kategori belum aktif. Hubungi admin."},400);
        }
        const updated = await c.query('UPDATE "Service" SET "isPublished"=$1,"updatedAt"=NOW() WHERE "id"=$2 AND "providerId"=$3 RETURNING "id","isPublished","updatedAt"',[body.isPublished,service.rows[0].id,provider.rows[0].id]);
        return json({success:true,data:updated.rows[0]});
      });
    } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Provider service publish failed",e); return json({success:false,message:"Status layanan gagal diperbarui."},503); }
  }

  if (path === "/api/v1/bookings" && request.method === "POST") {
    try {
      const body = await readRequestBody(request);
      const serviceId = typeof body.serviceId === "string" ? body.serviceId : "";
      const startsAt = typeof body.startsAt === "string" ? new Date(body.startsAt) : new Date(NaN);
      const durationMinutes = Number(body.durationMinutes);
      const attendeeCount = Number(body.attendeeCount ?? 1);
      const serviceMode = typeof body.serviceMode === "string" ? body.serviceMode.toUpperCase() : "";
      const customerNote = typeof body.customerNote === "string" ? body.customerNote.trim() : "";
      if (!/^[0-9a-f-]{36}$/i.test(serviceId) || !Number.isFinite(startsAt.getTime()) ||
          !Number.isInteger(durationMinutes) || durationMinutes < 15 || durationMinutes > 1440 ||
          !Number.isInteger(attendeeCount) || attendeeCount < 1 || attendeeCount > 50 ||
          !["ONLINE","OFFLINE"].includes(serviceMode) || customerNote.length > 2000)
        return json({success:false,message:"Periksa layanan, jadwal, durasi, jumlah peserta, dan catatan booking."},400);
      if (startsAt.getTime() < Date.now() + 15*60*1000) return json({success:false,message:"Jadwal booking harus minimal 15 menit dari sekarang."},400);
      const endsAt = new Date(startsAt.getTime() + durationMinutes*60*1000);
      return await db(env, async c => {
        const user = await getSessionUser(c,request);
        if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
        if (user.role !== "CUSTOMER") return json({success:false,message:"Hanya akun pelanggan yang dapat membuat booking."},403);
        const limited = await userActionRateLimit(env,user.id,"booking-create"); if (limited) return limited;
        await c.query("BEGIN");
        try {
          const found = await c.query(
            `SELECT s."id",s."providerId",p."userId" AS "providerUserId",s."mode",s."priceAmount",s."priceUnit",s."durationMinutes",s."currency",p."id" AS "providerProfileId",p."verificationStatus",cr."rateBps",cr."minFee",cr."maxFee" FROM "Service" s JOIN "ProviderProfile" p ON p."id"=s."providerId" JOIN "CommissionRule" cr ON cr."categoryId"=s."categoryId" AND cr."isActive"=TRUE JOIN "User" u ON u."id"=p."userId" WHERE s."id"=$1 AND s."isPublished"=TRUE AND p."verificationStatus"='VERIFIED' AND u."status"='ACTIVE' FOR UPDATE OF s`,
            [serviceId],
          );
          const service = found.rows[0];
          if (!service) { await c.query("ROLLBACK"); return json({success:false,message:"Layanan tidak tersedia atau provider belum memenuhi persyaratan."},404); }
          if (service.providerUserId === user.id) { await c.query("ROLLBACK"); return json({success:false,message:"Kamu tidak dapat memesan layanan sendiri."},400); }
          if (service.mode !== "BOTH" && service.mode !== serviceMode) { await c.query("ROLLBACK"); return json({success:false,message:"Mode layanan yang dipilih tidak tersedia."},400); }
          if (service.durationMinutes && durationMinutes !== service.durationMinutes) { await c.query("ROLLBACK"); return json({success:false,message:"Durasi booking harus sesuai durasi layanan."},400); }
          const availability = await c.query(
            'SELECT 1 FROM "Availability" WHERE "providerId"=$1 AND "isBlocked"=TRUE AND "startsAt"<$3 AND "endsAt">$2 LIMIT 1',
            [service.providerProfileId,startsAt,endsAt],
          );
          if (availability.rows[0]) { await c.query("ROLLBACK"); return json({success:false,message:"Provider tidak tersedia pada jadwal tersebut."},409); }
          await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[service.providerUserId]);
          const overlap = await c.query(
            'SELECT 1 FROM "Booking" WHERE "providerId"=$1 AND "status" IN (\'PENDING_PROVIDER\',\'ACCEPTED\',\'AWAITING_PAYMENT\',\'PAID\',\'IN_PROGRESS\') AND "startsAt"<$3 AND "endsAt">$2 LIMIT 1',
            [service.providerUserId,startsAt,endsAt],
          );
          if (overlap.rows[0]) { await c.query("ROLLBACK"); return json({success:false,message:"Jadwal bertabrakan dengan booking lain."},409); }
          let units = 1;
          if (service.priceUnit === "HOUR") units = Math.ceil(durationMinutes/60);
          else if (service.priceUnit === "DAY") units = Math.ceil(durationMinutes/1440);
          const serviceAmount = Number(service.priceAmount)*units;
          const rawFee = Math.floor(serviceAmount*Number(service.rateBps)/10000);
          const platformFee = Math.min(service.maxFee == null ? Number.MAX_SAFE_INTEGER : Number(service.maxFee),Math.max(Number(service.minFee),rawFee));
          const totalAmount = serviceAmount+platformFee;
          if (![serviceAmount,platformFee,totalAmount].every(Number.isSafeInteger) || totalAmount > 2000000000) {
            await c.query("ROLLBACK"); return json({success:false,message:"Perhitungan harga layanan tidak valid."},400);
          }
          const id = crypto.randomUUID();
          const created = await c.query(
            'INSERT INTO "Booking" ("id","customerId","providerId","serviceId","status","startsAt","endsAt","durationMinutes","attendeeCount","serviceMode","currency","serviceAmount","platformFee","travelFee","totalAmount","customerNote","createdAt","updatedAt") VALUES ($1,$2,$3,$4,\'PENDING_PROVIDER\',$5,$6,$7,$8,$9,$10,$11,$12,0,$13,$14,NOW(),NOW()) RETURNING "id","status","startsAt","endsAt","durationMinutes","attendeeCount","serviceAmount","platformFee","travelFee","totalAmount","currency"',
            [id,user.id,service.providerUserId,service.id,startsAt,endsAt,durationMinutes,attendeeCount,serviceMode,service.currency,serviceAmount,platformFee,totalAmount,customerNote || null],
          );
          await c.query("COMMIT");
          return json({success:true,message:"Booking berhasil dikirim ke provider. Pembayaran tersedia setelah provider menerima pesanan.",data:created.rows[0]},201);
        } catch(e) { await c.query("ROLLBACK"); throw e; }
      });
    } catch(e) {
      if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status);
      console.error("Booking create failed",e);
      return json({success:false,message:"Booking gagal dibuat."},503);
    }
  }

  if (path === "/api/v1/payments/checkout" && request.method === "POST") {
    try {
      const body = await readRequestBody(request);
      const bookingId = typeof body.bookingId === "string" ? body.bookingId : "";
      if (!/^[0-9a-f-]{36}$/i.test(bookingId)) return json({success:false,message:"ID booking tidak valid."},400);
      if (!env.MIDTRANS_SERVER_KEY) return json({success:false,message:"Pembayaran belum dikonfigurasi di server Preview."},503);
      const limitedKey = env.MIDTRANS_SERVER_KEY;
      const base = env.MIDTRANS_IS_PRODUCTION === "true" ? "https://api.midtrans.com" : "https://api.sandbox.midtrans.com";
      return await db(env, async c => {
        const user = await getSessionUser(c,request);
        if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
        if (user.role !== "CUSTOMER") return json({success:false,message:"Hanya pelanggan yang dapat membayar booking."},403);
        const limited = await userActionRateLimit(env,user.id,"payment-checkout"); if (limited) return limited;
        await c.query("BEGIN");
        try {
          const result = await c.query(
            'SELECT b."id",b."totalAmount",b."currency",b."status",pr."displayName",u."email",u."phone" FROM "Booking" b JOIN "User" u ON u."id"=b."customerId" LEFT JOIN "Profile" pr ON pr."userId"=u."id" WHERE b."id"=$1 AND b."customerId"=$2 FOR UPDATE OF b',
            [bookingId,user.id],
          );
          const booking = result.rows[0];
          if (!booking) { await c.query("ROLLBACK"); return json({success:false,message:"Booking tidak ditemukan."},404); }
          if (booking.status !== "AWAITING_PAYMENT") { await c.query("ROLLBACK"); return json({success:false,message:"Booking belum siap dibayar atau sudah diproses."},409); }
          const existing = await c.query('SELECT "status" FROM "Payment" WHERE "bookingId"=$1 LIMIT 1',[bookingId]);
          if (existing.rows[0]?.status === "SUCCEEDED") { await c.query("ROLLBACK"); return json({success:false,message:"Pembayaran booking ini sudah berhasil."},409); }
          const orderId = "MAVO-"+booking.id;
          const auth = btoa(limitedKey+":");
          const response = await fetch(base+"/v2/charge",{
            method:"POST",
            headers:{"Authorization":"Basic "+auth,"Content-Type":"application/json","Accept":"application/json"},
            body:JSON.stringify({
              payment_type:"bank_transfer",
              transaction_details:{order_id:orderId,gross_amount:Number(booking.totalAmount)},
              customer_details:{first_name:booking.displayName||"MAVO Customer",email:booking.email||undefined,phone:booking.phone||undefined},
              bank_transfer:{bank:"bca"},
            }),
          });
          const gateway = await response.json() as Record<string,any>;
          if (!response.ok || gateway.status_code && !["200","201"].includes(String(gateway.status_code))) {
            await c.query("ROLLBACK");
            console.error("Midtrans charge rejected",gateway.status_code,gateway.status_message);
            return json({success:false,message:"Midtrans belum dapat membuat instruksi pembayaran. Coba lagi."},502);
          }
          const saved = await c.query(
            'INSERT INTO "Payment" ("id","bookingId","gateway","gatewayReference","amount","currency","status","createdAt") VALUES ($1,$2,\'MIDTRANS\',$3,$4,$5,\'PENDING\',NOW()) ON CONFLICT ("bookingId") DO UPDATE SET "gateway"=\'MIDTRANS\',"gatewayReference"=EXCLUDED."gatewayReference","amount"=EXCLUDED."amount","currency"=EXCLUDED."currency","status"=\'PENDING\' WHERE "Payment"."status" <> \'SUCCEEDED\' RETURNING "id"',
            [crypto.randomUUID(),booking.id,orderId,Number(booking.totalAmount),booking.currency||"IDR"],
          );
          if (!saved.rows[0]) { await c.query("ROLLBACK"); return json({success:false,message:"Pembayaran sudah diproses."},409); }
          await c.query("COMMIT");
          return json({success:true,message:"Instruksi pembayaran berhasil dibuat.",data:{orderId,gateway:"MIDTRANS",transaction:gateway}},201);
        } catch(e) { await c.query("ROLLBACK"); throw e; }
      });
    } catch(e) {
      if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status);
      console.error("Payment checkout failed",e);
      return json({success:false,message:"Checkout pembayaran gagal diproses."},503);
    }
  }

  if (path === "/api/v1/payments/midtrans/webhook" && request.method === "POST") {
    try {
      const payload = await readRequestBody(request);
      const key = env.MIDTRANS_SERVER_KEY;
      if (!key) return json({success:false,message:"Webhook belum dikonfigurasi."},503);
      const orderId = typeof payload.order_id === "string" ? payload.order_id : "";
      const statusCode = typeof payload.status_code === "string" ? payload.status_code : String(payload.status_code ?? "");
      const grossAmount = typeof payload.gross_amount === "string" ? payload.gross_amount : String(payload.gross_amount ?? "");
      const signature = typeof payload.signature_key === "string" ? payload.signature_key.toLowerCase() : "";
      if (!orderId.startsWith("MAVO-") || !payload.transaction_status || !payload.transaction_id || !signature)
        return json({success:false,message:"Payload webhook tidak lengkap."},400);
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-512",encoder.encode(orderId+statusCode+grossAmount+key)));
      const expected = toHex(digest);
      if (signature.length !== expected.length) return json({success:false,message:"Signature webhook tidak valid."},401);
      const signatureBytes = encoder.encode(signature), expectedBytes = encoder.encode(expected);
      let signatureMismatch = 0;
      for (let i=0;i<signatureBytes.length;i++) signatureMismatch |= signatureBytes[i]^expectedBytes[i];
      if (signatureMismatch !== 0) return json({success:false,message:"Signature webhook tidak valid."},401);
      const paid = ["settlement","capture"].includes(String(payload.transaction_status));
      const failed = ["deny","cancel","expire"].includes(String(payload.transaction_status));
      return await db(env,async c=>{
        await c.query("BEGIN");
        try {
          const eventKey = orderId+":"+String(payload.transaction_status)+":"+String(payload.transaction_id);
          const inserted = await c.query(
            'INSERT INTO "PaymentWebhookEvent" ("id","gateway","eventKey","gatewayOrderId","eventType","payload","createdAt") VALUES ($1,\'MIDTRANS\',$2,$3,$4,$5::jsonb,NOW()) ON CONFLICT ("eventKey") DO NOTHING RETURNING "id"',
            [crypto.randomUUID(),eventKey,orderId,String(payload.transaction_status),JSON.stringify(payload)],
          );
          if (!inserted.rows[0]) { await c.query("COMMIT"); return json({success:true,received:true,duplicate:true}); }
          const paymentResult = await c.query('SELECT p."id",p."amount",p."bookingId" FROM "Payment" p WHERE p."gatewayReference"=$1 FOR UPDATE',[orderId]);
          const payment = paymentResult.rows[0];
          if (!payment) { await c.query("ROLLBACK"); return json({success:false,message:"Pembayaran untuk order ini tidak ditemukan."},404); }
          const notifiedAmount = Number(grossAmount);
          if (!Number.isFinite(notifiedAmount) || Math.round(notifiedAmount)!==Number(payment.amount)) {
            await c.query("ROLLBACK"); return json({success:false,message:"Nominal webhook tidak sesuai dengan tagihan."},400);
          }
          const paymentStatus = paid ? "SUCCEEDED" : failed ? (String(payload.transaction_status)==="expire"?"EXPIRED":"FAILED") : "PENDING";
          await c.query('UPDATE "Payment" SET "status"=$1,"paidAt"=$2 WHERE "id"=$3',[paymentStatus,paid?new Date():null,payment.id]);
          if (paid) await c.query('UPDATE "Booking" SET "status"=\'PAID\',"updatedAt"=NOW() WHERE "id"=$1 AND "status"=\'AWAITING_PAYMENT\'',[payment.bookingId]);
          else if (failed) await c.query('UPDATE "Booking" SET "status"=\'AWAITING_PAYMENT\',"updatedAt"=NOW() WHERE "id"=$1 AND "status" NOT IN (\'CANCELLED\',\'REJECTED\',\'COMPLETED\')',[payment.bookingId]);
          await c.query('UPDATE "PaymentWebhookEvent" SET "processedAt"=NOW() WHERE "eventKey"=$1',[eventKey]);
          await c.query("COMMIT");
          return json({success:true,received:true});
        } catch(e) { await c.query("ROLLBACK"); throw e; }
      });
    } catch(e) {
      if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status);
      console.error("Midtrans webhook failed",e);
      return json({success:false,message:"Webhook pembayaran gagal diproses."},503);
    }
  }

  const bookingActionMatch = path.match(/^\/api\/v1\/bookings\/([0-9a-f-]{36})\/action$/i);
  if (bookingActionMatch && request.method === "POST") {
    try {
      return await db(env, async c => {
        const user = await getSessionUser(c, request);
        if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
        if (!["CUSTOMER","PROVIDER"].includes(user.role)) return json({success:false,message:"Akses tidak diizinkan."},403);
        const body = await readRequestBody(request);
        const action = typeof body.action === "string" ? body.action.toUpperCase() : "";
        const allowed = user.role === "PROVIDER"
          ? ["ACCEPT","REJECT","START","COMPLETE"]
          : ["CANCEL"];
        if (!allowed.includes(action)) return json({success:false,message:"Aksi booking tidak diizinkan untuk akun ini."},403);
        await c.query("BEGIN");
        try {
          const bookingResult = await c.query(
            'SELECT b."id",b."status",b."providerId",b."customerId",pay."status" AS "paymentStatus" FROM "Booking" b LEFT JOIN "Payment" pay ON pay."bookingId"=b."id" WHERE b."id"=$1 FOR UPDATE OF b',
            [bookingActionMatch[1]],
          );
          const booking = bookingResult.rows[0];
          if (!booking) { await c.query("ROLLBACK"); return json({success:false,message:"Booking tidak ditemukan."},404); }
          if (user.role === "PROVIDER" && booking.providerId !== user.id) { await c.query("ROLLBACK"); return json({success:false,message:"Booking ini bukan milik provider."},403); }
          if (user.role === "CUSTOMER" && booking.customerId !== user.id) { await c.query("ROLLBACK"); return json({success:false,message:"Booking ini bukan milik akunmu."},403); }
          let nextStatus = "";
          if (action === "ACCEPT" && booking.status === "PENDING_PROVIDER") nextStatus = "AWAITING_PAYMENT";
          else if (action === "REJECT" && booking.status === "PENDING_PROVIDER") nextStatus = "REJECTED";
          else if (action === "START" && booking.status === "PAID" && booking.paymentStatus === "SUCCEEDED") nextStatus = "IN_PROGRESS";
          else if (action === "COMPLETE" && booking.status === "IN_PROGRESS") nextStatus = "COMPLETED";
          else if (action === "CANCEL" && ["PENDING_PROVIDER","ACCEPTED","AWAITING_PAYMENT"].includes(booking.status) && !["PENDING","SUCCEEDED"].includes(booking.paymentStatus ?? "")) nextStatus = "CANCELLED";
          else {
            await c.query("ROLLBACK");
            return json({success:false,message:"Aksi tidak sesuai dengan status booking saat ini."},409);
          }
          const updated = await c.query(
            'UPDATE "Booking" SET "status"=$1,"updatedAt"=NOW() WHERE "id"=$2 RETURNING "id","status","updatedAt"',
            [nextStatus,booking.id],
          );
          await c.query("COMMIT");
          return json({success:true,message:"Status booking berhasil diperbarui.",data:updated.rows[0]});
        } catch(e) { await c.query("ROLLBACK"); throw e; }
      });
    } catch(e) {
      if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status);
      console.error("Booking action failed",e);
      return json({success:false,message:"Aksi booking gagal diproses."},503);
    }
  }

  if (request.method !== "GET") return json({ success: false, message: "Method not allowed" }, 405);
  if (path === "/" || path === "/health" || path === "/api/health") return json({ success: true, service: "MAVO-api-worker", status: "ok" });
  if (path === "/health/db" || path === "/api/health/db") {
   try {
    await db(env, c => c.query("SELECT 1"));
    return json({ success: true, database: "connected" });
   } catch (e) {
    console.error("DB health failed", e);
    return json({ success: false, database: "disconnected", message: "Database connection failed" }, 503);
   }
  }
  if (path === "/api/v1/bookings" && request.method === "GET") {
   try {
    return await db(env, async c => {
      const user = await getSessionUser(c, request);
      if (!user) return json({success:false,message:"Sesi tidak valid. Silakan login kembali."},401);
      if (!["CUSTOMER","PROVIDER"].includes(user.role)) return json({success:false,message:"Akses tidak diizinkan."},403);
      const counterpartColumn = user.role === "PROVIDER" ? "customerId" : "providerId";
      const result = await c.query(
        `SELECT b."id",b."status",b."startsAt",b."endsAt",b."durationMinutes",b."attendeeCount",
          b."serviceMode",b."currency",b."serviceAmount",b."platformFee",b."travelFee",b."totalAmount",
          b."customerNote",b."createdAt",b."updatedAt",$2 AS "viewerRole",
          json_build_object('id',s."id",'title',s."title",'mode',s."mode",'priceUnit',s."priceUnit") AS "service",
          json_build_object('id',other."id",'profile',json_build_object('displayName',pr."displayName",'avatarUrl',pr."avatarUrl")) AS "otherParty",
          CASE WHEN pay."id" IS NULL THEN NULL ELSE json_build_object('status',pay."status",'amount',pay."amount",'currency',pay."currency') END AS "payment"
         FROM "Booking" b
         JOIN "Service" s ON s."id"=b."serviceId"
         JOIN "User" other ON other."id"=b."${counterpartColumn}"
         LEFT JOIN "Profile" pr ON pr."userId"=other."id"
         LEFT JOIN "Payment" pay ON pay."bookingId"=b."id"
         WHERE b."${user.role === "PROVIDER" ? "providerId" : "customerId"}"=$1
         ORDER BY b."createdAt" DESC LIMIT 100`,
        [user.id,user.role],
      );
      return json({success:true,count:result.rowCount,data:result.rows});
    });
   } catch(e) { console.error("Bookings list failed",e); return json({success:false,message:"Booking gagal dimuat."},503); }
  }
  if (path === "/api/v1/categories") {
   try {
    const r = await db(env, c => c.query('SELECT "id", "name", "slug", "pillar", "parentId" FROM "Category" WHERE "isActive" = TRUE ORDER BY "pillar", "name"'));
    return json({ success: true, data: r.rows });
   } catch (e) { console.error("Categories query failed", e); return json({ success: false, message: "Unable to load categories" }, 503); }
  }
  if (path === "/api/v1/services") {
   const q=(url.searchParams.get("q")||"").trim().slice(0,100), category=(url.searchParams.get("category")||"").trim().slice(0,80), pillar=(url.searchParams.get("pillar")||"").trim().slice(0,40), city=(url.searchParams.get("city")||"").trim().slice(0,80), limit=Math.min(Math.max(Number(url.searchParams.get("limit")||20),1),50);
   try {
    const r = await db(env, c => c.query(`SELECT s."id",s."title",s."description",s."mode",s."priceAmount",s."currency",s."priceUnit",s."durationMinutes",s."city",s."province",c."name" AS "categoryName",c."slug" AS "categorySlug",c."pillar",p."verificationStatus",p."averageRating",p."reviewCount",pr."displayName" AS "providerName",pr."avatarUrl" AS "providerAvatar"
     FROM "Service" s JOIN "Category" c ON c."id"=s."categoryId" JOIN "ProviderProfile" p ON p."id"=s."providerId" JOIN "User" u ON u."id"=p."userId" LEFT JOIN "Profile" pr ON pr."userId"=u."id"
     WHERE s."isPublished"=TRUE AND u."status"='ACTIVE' AND ($1='' OR s."title" ILIKE '%'||$1||'%' OR s."description" ILIKE '%'||$1||'%') AND ($2='' OR c."slug"=$2) AND ($3='' OR c."pillar"=$3) AND ($4='' OR s."city" ILIKE '%'||$4||'%')
     ORDER BY (p."verificationStatus"='VERIFIED') DESC,p."averageRating" DESC NULLS LAST,s."createdAt" DESC LIMIT $5`,[q,category,pillar,city,limit]));
    return json({ success:true, count:r.rowCount, data:r.rows });
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Services query failed",e); return json({ success:false,message:"Unable to load services" },503); }
  }
  const m=path.match(/^\/api\/v1\/services\/([0-9a-f-]{36})$/i);
  if (m) {
   try {
    const r=await db(env,c=>c.query(`SELECT s."id",s."title",s."description",s."mode",s."priceAmount",s."currency",s."priceUnit",s."durationMinutes",s."city",s."province",c."name" AS "categoryName",c."slug" AS "categorySlug",c."pillar",p."verificationStatus",p."averageRating",p."reviewCount",p."experienceYears",p."languages",pr."displayName" AS "providerName",pr."avatarUrl" AS "providerAvatar",pr."bio" AS "providerBio"
     FROM "Service" s JOIN "Category" c ON c."id"=s."categoryId" JOIN "ProviderProfile" p ON p."id"=s."providerId" JOIN "User" u ON u."id"=p."userId" LEFT JOIN "Profile" pr ON pr."userId"=u."id"
     WHERE s."id"=$1 AND s."isPublished"=TRUE AND u."status"='ACTIVE' LIMIT 1`,[m[1]]));
    if(!r.rows[0]) return json({success:false,message:"Service not found"},404);
    return json({success:true,data:r.rows[0]});
   } catch(e) { if (e instanceof RequestBodyError) return json({success:false,message:e.message},e.status); console.error("Service detail query failed",e); return json({success:false,message:"Unable to load service"},503); }
  }
  return json({ success:false,message:"Not found" },404);
 }
} satisfies ExportedHandler<Env>;