-- The time zone of lines without one, and the octet counts, at fixed moments. See run.sh:
--   TZ=Europe/Rome SYSLOG_TZ_OFFSET= luajit time.lua map_syslog_level.lua
local real_date, now = os.date, 0
os.time = function() return now end
os.date = function(format, at) return real_date(format, at or now) end
dofile(arg[1])

local function utc(text)
    local y, mo, d, h, mi, s = text:match("(%d+)-(%d+)-(%d+)T(%d+):(%d+):(%d+)")
    y, mo = tonumber(y), tonumber(mo)
    if mo <= 2 then y, mo = y - 1, mo + 12 end
    return (365 * y + math.floor(y / 4) - math.floor(y / 100) + math.floor(y / 400)
        + math.floor((153 * (mo - 3) + 2) / 5) + d - 719469) * 86400 + h * 3600 + mi * 60 + s
end

local failed, passed = 0, 0
local function result(ok, text)
    if ok then passed = passed + 1 else failed = failed + 1; print("FAIL " .. text) end
end

local tz, offset = os.getenv("TZ") or "", os.getenv("SYSLOG_TZ_OFFSET") or ""
-- arrival in UTC, time in the line, expected UTC, zone abbreviation in the line
local cases = {
    ["Europe/Rome "] = {
        { "2026-07-10T12:00:01", "Jul 10 14:00:00", "2026-07-10T12:00:00" },
        { "2026-12-22T17:49:38", "Dec 22 18:49:37", "2026-12-22T17:49:37" },
        -- midnight and New Year, on both sides
        { "2026-07-10T21:59:59", "Jul 10 23:59:58", "2026-07-10T21:59:58" },
        { "2026-07-10T22:00:05", "Jul 11 00:00:01", "2026-07-10T22:00:01" },
        { "2026-12-31T23:10:01", "Jan  1 00:10:00", "2026-12-31T23:10:00" },
        { "2026-12-31T23:00:30", "Dec 31 23:59:58", "2026-12-31T22:59:58" },
        { "2027-01-01T00:00:30", "Dec 31 23:59:58", "2026-12-31T22:59:58" },
        { "2027-01-01T08:00:00", "Jan  1 09:00:00", "2027-01-01T08:00:00" },
        { "2027-01-15T08:00:00", "Dec 20 09:00:00", "2026-12-20T08:00:00" },
        { "2026-12-22T08:00:00", "Jan 20 09:00:00", "2026-01-20T08:00:00" },
        -- 25 October 2026: 02:00 to 03:00 happens twice
        { "2026-10-25T00:00:00", "Oct 25 01:59:59", "2026-10-24T23:59:59" },
        { "2026-10-25T00:30:02", "Oct 25 02:30:00", "2026-10-25T00:30:00" },
        { "2026-10-25T00:59:59", "Oct 25 02:59:58", "2026-10-25T00:59:58" },
        { "2026-10-25T01:00:01", "Oct 25 02:00:00", "2026-10-25T01:00:00" },
        { "2026-10-25T01:30:02", "Oct 25 02:30:00", "2026-10-25T01:30:00" },
        { "2026-10-25T02:00:02", "Oct 25 03:00:00", "2026-10-25T02:00:00" },
        -- 29 March 2026: 02:00 to 03:00 does not exist
        { "2026-03-29T01:00:00", "Mar 29 01:59:59", "2026-03-29T00:59:59" },
        { "2026-03-29T01:30:01", "Mar 29 02:30:00", "2026-03-29T01:30:00" },
        { "2026-03-29T01:00:01", "Mar 29 03:00:00", "2026-03-29T01:00:00" },
        -- with a year, without a zone, with one
        { "2026-12-22T12:00:00", "Jul 10 2026 14:00:00", "2026-07-10T12:00:00" },
        { "2026-07-10T12:00:01", "2026-07-10T14:00:00", "2026-07-10T12:00:00" },
        { "2026-07-10T12:00:01", "2026-07-10T14:00:00+05:00", "2026-07-10T09:00:00" },
        { "2026-07-10T12:00:01", "2026-07-10T14:00:00Z", "2026-07-10T14:00:00" },
        { "2026-07-10T12:00:01", "Jul 10 12:00:00", "2026-07-10T12:00:00", "UTC" },
        { "2026-07-10T12:00:01", "Jul 10 14:00:00", "2026-07-10T12:00:00", "CEST" },
    },
    ["Europe/Rome 0"] = {
        { "2026-07-10T12:00:01", "Jul 10 12:00:00", "2026-07-10T12:00:00" },
        { "2027-01-01T00:00:30", "Dec 31 23:59:58", "2026-12-31T23:59:58" },
    },
    ["Europe/Rome 5.5"] = { { "2026-07-10T12:00:01", "Jul 10 17:30:00", "2026-07-10T12:00:00" } },
    ["Europe/Rome -5"] = {
        { "2026-07-10T12:00:01", "Jul 10 07:00:00", "2026-07-10T12:00:00" },
        { "2026-07-10T12:00:01", "Jul 10 12:00:00", "2026-07-10T12:00:00", "UTC" },
    },
    ["America/New_York "] = {
        { "2026-07-11T03:59:59", "Jul 10 23:59:58", "2026-07-11T03:59:58" },
        { "2027-01-01T04:59:59", "Dec 31 23:59:58", "2027-01-01T04:59:58" },
        { "2027-01-01T05:00:01", "Jan  1 00:00:00", "2027-01-01T05:00:00" },
        { "2026-11-01T05:31:00", "Nov  1 01:30:00", "2026-11-01T05:30:00" },
        { "2026-11-01T06:31:00", "Nov  1 01:30:00", "2026-11-01T06:30:00" },
    },
    ["Asia/Kolkata "] = { { "2026-07-10T12:00:01", "Jul 10 17:30:00", "2026-07-10T12:00:00" } },
    [" "] = {
        { "2026-07-10T12:00:01", "Jul 10 12:00:00", "2026-07-10T12:00:00" },
        { "2027-01-01T00:00:30", "Dec 31 23:59:58", "2026-12-31T23:59:58" },
    },
    ["Europe/Rom "] = { { "2026-07-10T12:00:01", "Jul 10 12:00:00", "2026-07-10T12:00:00" } },
}
for _, c in ipairs(assert(cases[tz .. " " .. offset], "no cases for this zone")) do
    now = utc(c[1])
    local _, at = map_syslog_level("syslog.tcp", 0, { pri = "14", time = c[2], message = "x", zone = c[4] })
    result(math.floor(at) == utc(c[3]), string.format("%s, arrived %s: got %s, want %s", c[2], c[1],
        real_date("!%Y-%m-%dT%H:%M:%S", math.floor(at)), c[3]))
end

-- one line, the messages it holds; none: it is left alone
for _, c in ipairs({
    { "8 <14>one", "<14>one" },
    { "7 <14>one", "<14>one" },
    { "7 <14>one7 <14>two", "<14>one", "<14>two" },
    { "7 <14>one40 <14>first line", "<14>one", "<14>first line" },
    { "3 <14>one" }, { "0 <14>one" }, { "7 one" }, { "7 <14>one two" }, { "<14>one" }, { "12 <b>text" },
}) do
    local code, _, out = split_octet_frames("syslog.udp", 0, { line = c[1] })
    local ok = code == (c[2] and 2 or 0)
    if ok and code == 2 then
        ok = #out == #c - 1
        for i = 2, #c do ok = ok and out[i - 1] ~= nil and out[i - 1].line == c[i] end
    end
    result(ok, "octet counting: " .. c[1])
end

-- a message read again, shorter each time, is left out; the next one is not
local kept = {}
for _, line in ipairs({ "<14>\195\168 one", "14>\195\168 one", "4>\195\168 one", ">\195\168 one", "\195\168 one", "",
    " one", "one", "ne", "e", "<14>two", "<14>two", "text" }) do
    if split_octet_frames("syslog.tcp", 0, { line = line }) ~= -1 then kept[#kept + 1] = line end
end
result(table.concat(kept, "|") == "<14>\195\168 one||<14>two|<14>two|text", "repeated message: " .. table.concat(kept, "|"))

print(string.format("time.lua TZ=%s SYSLOG_TZ_OFFSET=%s: %d passed, %d failed", tz, offset, passed, failed))
os.exit(failed == 0 and 0 or 1)
