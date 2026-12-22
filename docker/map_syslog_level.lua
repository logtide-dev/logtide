-- Turns a syslog record into a LogTide log.
--
-- The record comes from the parsers of parsers.conf: pri, time, host, ident,
-- pid, msgid, extradata and message, plus "line", the text as received. It has
-- only "line" when no format matched: such a line is sent whole, with the level of its <pri> if it has one.
--
-- Syslog severity (pri % 8): 0 emergency, 1 alert, 2 critical, 3 error,
-- 4 warning, 5 notice, 6 info, 7 debug. LogTide maps them to its 5 levels.
--
-- TIME ZONE: an RFC 3164 time ("Jan 15 12:00:00") has none. Set
-- SYSLOG_TZ_OFFSET to the offset of the sender in hours (1 CET, 2 CEST, -5 EST).
-- Times that carry their zone (RFC 5424, RFC 3339) are never shifted.

local tz_offset_seconds = (tonumber(os.getenv("SYSLOG_TZ_OFFSET")) or 0) * 3600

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

local function fraction(digits)
    return tonumber("0" .. digits) or 0
end

-- The time of the message in UTC seconds, nil if there is none to read
local function read_time(text)
    if type(text) ~= "string" then return nil end

    local y, mo, d, h, mi, s, frac, zone =
        text:match("^(%d%d%d%d)%-(%d%d)%-(%d%d)[Tt ](%d%d):(%d%d):(%d%d)(%.?%d*)(.*)$")
    if y then
        local at = epoch(tonumber(y), tonumber(mo), tonumber(d), tonumber(h), tonumber(mi), tonumber(s))
            + fraction(frac)
        if zone == "Z" or zone == "z" then return at end
        local sign, zh, zm = zone:match("^([+-])(%d%d):?(%d%d)$")
        if not sign then return at - tz_offset_seconds end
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
        return epoch(in_year, months[name], tonumber(day), tonumber(h), tonumber(mi), tonumber(s))
            + fraction(frac) - tz_offset_seconds
    end
    if year then return at(tonumber(year)) end

    -- No year: this one, or the last one for December read in January
    local this_year = os.date("!*t").year
    local result = at(this_year)
    if result > os.time() + 2 * 86400 then result = at(this_year - 1) end
    return result
end

-- A header field, nil when absent or "-"
local function value(v)
    if v == nil or v == "" or v == "-" then return nil end
    return v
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

    local at = read_time(record["time"])
    if at then
        -- half a microsecond up: the output cuts, it does not round
        timestamp = at + 0.0000005
    end

    for _, key in ipairs({ "line", "pri", "version", "time", "host", "origin", "ident",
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
