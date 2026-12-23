-- Turns a syslog record into a LogTide log.
--
-- The record comes from the parsers of parsers.conf: pri, time, host, ident,
-- pid, msgid, extradata and message, plus "line", the text as received. It has
-- only "line" when no format matched: such a line is sent whole, with the level of its <pri> if it has one.
--
-- Syslog severity (pri % 8): 0 emergency, 1 alert, 2 critical, 3 error,
-- 4 warning, 5 notice, 6 info, 7 debug. LogTide maps them to its 5 levels.
--
-- TIME ZONE: an RFC 3164 time ("Jan 15 12:00:00") has none. It is read in the
-- zone of TZ (Europe/Rome), summer time included, or in UTC without TZ.
-- SYSLOG_TZ_OFFSET, a fixed number of hours (1, -5, 5.5, 0 too), wins over TZ.
-- Times that carry their zone (RFC 5424, RFC 3339, "UTC:" of Cisco) are never shifted.

local offset_setting = os.getenv("SYSLOG_TZ_OFFSET") or ""
local fixed_offset = tonumber(offset_setting)
local tz = os.getenv("TZ") or ""

if not fixed_offset then
    if offset_setting ~= "" then
        io.stderr:write("syslog: SYSLOG_TZ_OFFSET is not a number of hours, it is ignored\n")
    end
    -- The C library reads an unknown name as UTC and says nothing. A name with
    -- digits may be a rule such as CET-1CEST.
    local zone_file = io.open("/usr/share/zoneinfo/" .. tz:gsub("^:", ""), "r")
    if zone_file then
        zone_file:close()
    elseif not tz:match("%d") then
        io.stderr:write("syslog: unknown time zone in TZ, times without a zone are read as UTC\n")
    end
end

local levels = { [0] = "emergency", "alert", "critical", "error", "warning", "notice", "info", "debug" }

local months = { Jan = 1, Feb = 2, Mar = 3, Apr = 4, May = 5, Jun = 6,
                 Jul = 7, Aug = 8, Sep = 9, Oct = 10, Nov = 11, Dec = 12 }

-- Seconds since 1970 of a UTC date (os.time would use the zone of the container)
local function epoch(year, month, day, hour, min, sec)
    if month <= 2 then year, month = year - 1, month + 12 end
    local days = 365 * year + math.floor(year / 4) - math.floor(year / 100)
        + math.floor(year / 400) + math.floor((153 * (month - 3) + 2) / 5) + day - 719469
    return days * 86400 + hour * 3600 + min * 60 + sec
end

-- Seconds the zone of TZ is ahead of UTC at that moment
local function zone_offset(at)
    at = math.floor(at)
    local d = os.date("*t", at)
    return epoch(d.year, d.month, d.day, d.hour, d.min, d.sec) - at
end

-- UTC seconds of a wall clock time, given as if it were UTC
local function to_utc(wall, now)
    if fixed_offset then return wall - fixed_offset * 3600 end
    local before, after = zone_offset(wall - 86400), zone_offset(wall + 86400)
    if before == after then return wall - before end

    -- The clocks change within a day of it
    local old, new = wall - before, wall - after
    local is_old, is_new = zone_offset(old) == before, zone_offset(new) == after
    if is_old and is_new then
        -- The hour that happens twice: the second one, unless it is still to come
        if new > now + 300 then return old end
        return new
    end
    if is_new then return new end
    -- Also the hour that is skipped, from a clock that was not moved
    return old
end

local function fraction(digits)
    return tonumber("0" .. digits) or 0
end

-- The time of the message in UTC seconds, nil if there is none to read
local function read_time(text, abbreviation)
    if type(text) ~= "string" then return nil end
    local now = os.time()

    local y, mo, d, h, mi, s, frac, zone =
        text:match("^(%d%d%d%d)%-(%d%d)%-(%d%d)[Tt ](%d%d):(%d%d):(%d%d)(%.?%d*)(.*)$")
    if y then
        local at = epoch(tonumber(y), tonumber(mo), tonumber(d), tonumber(h), tonumber(mi), tonumber(s))
            + fraction(frac)
        if zone == "Z" or zone == "z" then return at end
        local sign, zh, zm = zone:match("^([+-])(%d%d):?(%d%d)$")
        if not sign then return to_utc(at, now) end
        local offset = zh * 3600 + zm * 60
        if sign == "-" then offset = -offset end
        return at - offset
    end

    local name, day, rest = text:match("^(%a+) +(%d+) +(.+)$")
    if not name then return nil end
    -- "DEC" and "December" too
    name = name:sub(1, 1):upper() .. name:sub(2, 3):lower()
    if not months[name] then return nil end
    local year, clock = rest:match("^(%d%d%d%d) (.+)$")
    h, mi, s, frac = (clock or rest):match("^(%d%d):(%d%d):(%d%d)(%.?%d*)$")
    if not h then return nil end

    local function at(in_year)
        local wall = epoch(in_year, months[name], tonumber(day), tonumber(h), tonumber(mi), tonumber(s))
            + fraction(frac)
        if abbreviation == "UTC" or abbreviation == "GMT" then return wall end
        return to_utc(wall, now)
    end
    if year then return at(tonumber(year)) end

    -- No year: the latest one that is not in the future. For January that can be
    -- the next year of UTC, for December the last one.
    local latest = os.date("!*t", now).year
    if months[name] == 1 then latest = latest + 1 end
    local result = at(latest)
    if result > now + 2 * 86400 then result = at(latest - 1) end
    return result
end

-- A header field, nil when absent or "-"
local function value(v)
    if v == nil or v == "" or v == "-" then return nil end
    return v
end

-- The messages of a line sent with octet counting (RFC 6587: "52 <14>1 ..."),
-- nil if it is not one. The last one can be longer than the line: a message
-- with a line break, cut there.
local function octet_frames(line)
    local frames, from = {}, 1
    repeat
        local count, start = line:match("^([1-9]%d*) ()<%d%d?%d?>", from)
        if not count then return nil end
        from = start + tonumber(count)
        frames[#frames + 1] = line:sub(start, from - 1)
    until from > #line
    return frames
end

-- Runs before the parsers. Port 514 takes one message per line, but a sender set
-- to octet counting may still end its messages with a line break.
local repeated
function split_octet_frames(tag, timestamp, record)
    local line = record["line"]
    if type(line) ~= "string" then return 0, timestamp, record end

    -- Fluent Bit 4.2 reads a message again, one character shorter each time,
    -- when an empty line follows it (fluent-bit issue 12476). Up to 4 shorter: a
    -- copy that begins in the middle of a UTF-8 character is not readable.
    if tag == "syslog.tcp" then
        local cut = repeated and #repeated - #line or 0
        if cut >= 1 and cut <= 4 and line == repeated:sub(cut + 1) then
            repeated = line
            return -1, timestamp, record
        end
        if line:match("^[%d ]*<%d") then repeated = line end
    end

    local frames = octet_frames(line)
    if not frames then return 0, timestamp, record end
    local records = {}
    for i, frame in ipairs(frames) do records[i] = { line = frame } end
    return 2, timestamp, records
end

function map_syslog_level(tag, timestamp, record)
    local line = record["line"]
    local pri = tonumber(record["pri"])
    local unmatched = line ~= nil and pri == nil
    if unmatched then
        pri = tonumber(line:match("^<(%d%d?%d?)>"))
    end

    local host = value(record["host"]) or value(record["origin"])
    local ident = value(record["ident"])
    local structured_data = value(record["extradata"])

    local message = line
    if not unmatched then
        -- RFC 5424 allows a BOM before the text
        message = (record["message"] or ""):gsub("^ *\239\187\191", ""):gsub("^ +", "")
        if message == "" then
            -- LogTide refuses an empty message
            message = structured_data or line or "-"
        end
    end

    -- An RFC 3164 line names its service as it did up to 1.9, so that alerts and
    -- filters keep matching: "app(worker)" is "app", "system,info" is "system".
    -- The whole tag goes to the metadata. RFC 5424 and 3339 keep the whole name.
    local service = ident
    if ident and type(record["time"]) == "string" and record["time"]:match("^%a") then
        service = value(ident:match("^[A-Za-z0-9_/.-]*"))
    end
    -- LogTide refuses a service longer than 100 characters
    service = (service or host or "syslog"):sub(1, 100)

    local metadata = {}
    if ident and ident ~= service then
        metadata["tag"] = ident
    end
    metadata["procid"] = value(record["pid"])
    metadata["msgid"] = value(record["msgid"])
    metadata["structured_data"] = structured_data

    local at = read_time(record["time"], record["zone"])
    if at then
        -- half a microsecond up: the output cuts, it does not round
        timestamp = at + 0.0000005
    end

    for _, key in ipairs({ "line", "pri", "version", "time", "zone", "host", "origin", "ident",
                           "pid", "msgid", "extradata" }) do
        record[key] = nil
    end
    record["message"] = message
    record["level"] = pri and levels[pri % 8] or "info"
    record["hostname"] = host
    record["service"] = service
    if next(metadata) then
        record["metadata"] = metadata
    end

    return 1, timestamp, record
end
