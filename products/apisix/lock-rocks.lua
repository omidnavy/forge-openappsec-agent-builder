#!/usr/bin/env luajit
-- Build a version-aware dependency graph from the exact installed LuaRocks tree.
-- This is graph capture, not yet a source lock: source refs still need immutable pins.
local root = assert(arg[1], "usage: lock-rocks.lua ROCKS_TREE LUAROCKS_SOURCE")
local luarocks_source = assert(arg[2], "missing LuaRocks source path")
local apisix_commit = assert(arg[3], "missing verified APISIX source commit")
local trace_path = assert(arg[4], "missing LuaRocks resolver trace")
local source_trace_path = assert(arg[5], "missing LuaRocks source-fetch trace")
package.path = luarocks_source .. "/src/?.lua;" .. luarocks_source .. "/src/?/init.lua;" .. package.path

local cfg = require("luarocks.core.cfg")
local initialized, init_error = cfg.init({ lua_version = "5.1" })
assert(initialized, "cannot initialize LuaRocks configuration: " .. tostring(init_error))
cfg.init_package_paths()

-- LuaRocks filesystem functions (including absolute_name) are installed here.
local fs = require("luarocks.fs")
fs.init()

local fetch = require("luarocks.fetch")
local vers = require("luarocks.core.vers")
local json = require("luarocks.vendor.dkjson")

local function quote(s)
    return "'" .. tostring(s):gsub("'", "'\\''") .. "'"
end

local function capture(command)
    local pipe = assert(io.popen(command .. " 2>&1", "r"))
    local output = pipe:read("*a")
    local ok, why, code = pipe:close()
    assert(ok, "command failed (" .. tostring(why) .. "/" .. tostring(code) .. "): " .. command .. "\n" .. output)
    return output
end

local function file_digest(path, command)
    local output = capture(command .. " " .. quote(path))
    local digest = output:match("^([0-9a-fA-F]+)")
    assert(digest, "cannot calculate digest for " .. path)
    return digest:lower()
end

local git_commit_cache = {}
local function resolve_git_source(source, package_name)
    local url = assert(source.url, "git source has no URL for " .. package_name)
    url = url:gsub("^git%+https://", "https://"):gsub("^git://", "https://")
    local ref, ref_kind = source.tag, "tag"
    if not ref and source.branch then ref, ref_kind = source.branch, "branch" end
    if package_name == "apisix" then
        return apisix_commit, "product-source-lock"
    end
    assert(ref, "git source has no tag or branch for " .. package_name)
    if ref:match("^[0-9a-fA-F]+$") and #ref == 40 then
        return ref:lower(), "source-ref-is-commit"
    end
    local cache_key = url .. "\n" .. ref_kind .. "\n" .. ref
    if git_commit_cache[cache_key] then return git_commit_cache[cache_key], "resolved-" .. ref_kind end

    -- Some rockspecs put a release tag in the "branch" field. LuaRocks accepts
    -- that ref for checkout, so source pinning must resolve either namespace.
    local candidates = {}
    if ref_kind == "tag" then
        candidates = { { kind = "tag", base = "refs/tags/" .. ref } }
    else
        candidates = {
            { kind = "branch", base = "refs/heads/" .. ref },
            { kind = "tag", base = "refs/tags/" .. ref }
        }
    end
    local command = "git ls-remote --quiet " .. quote(url)
    for _, candidate in ipairs(candidates) do
        command = command .. " " .. quote(candidate.base) .. " " .. quote(candidate.base .. "^{}")
    end
    local output = capture(command)
    local refs = {}
    for hash, returned_ref in output:gmatch("([0-9a-fA-F]+)%s+([^\r\n]+)") do
        refs[returned_ref] = hash:lower()
    end
    local commit, resolved_kind
    for _, candidate in ipairs(candidates) do
        commit = refs[candidate.base .. "^{}"] or refs[candidate.base]
        if commit then
            resolved_kind = candidate.kind
            break
        end
    end
    assert(commit and #commit == 40, "cannot resolve immutable Git commit for " .. package_name .. " (" .. url .. " " .. ref .. ")")
    git_commit_cache[cache_key] = commit
    return commit, "resolved-" .. resolved_kind
end

local function resolve_source(source, package_name)
    assert(source.url, "source URL missing for " .. package_name)
    local protocol = source.protocol or ""
    if protocol:find("git", 1, true) or source.url:match("^git://") or source.url:match("^git%+https://") then
        local commit, resolution = resolve_git_source(source, package_name)
        return { immutableCommit = commit, resolution = resolution }
    end
    local path = os.tmpname() .. ".archive"
    local ok, result = pcall(function()
        capture("curl -fsSL --retry 3 " .. quote(source.url) .. " -o " .. quote(path))
        if source.md5 then
            local md5 = file_digest(path, "md5sum")
            assert(md5 == source.md5:lower(), "MD5 mismatch for " .. package_name)
        end
        local sha256 = file_digest(path, "sha256sum")
        if source.sha256 then
            assert(sha256 == source.sha256:lower(), "SHA-256 mismatch for " .. package_name)
        end
        return sha256
    end)
    os.remove(path)
    assert(ok, "cannot pin archive source for " .. package_name .. ": " .. tostring(result))
    return { archiveSha256 = result, resolution = "downloaded-and-hashed" }
end

local function read_source_fetches()
    local rows, by_key = {}, {}
    local tab = string.char(9)
    for line in io.lines(source_trace_path) do
        local fields = {}
        for field in (line .. tab):gmatch("(.-)" .. tab) do
            fields[#fields + 1] = field
        end
        assert(#fields == 10, "malformed LuaRocks source trace row (expected 10 tab-separated fields): " .. line)
        local row = {
            sequence = #rows + 1,
            name = fields[1]:lower(),
            version = fields[2],
            protocol = fields[3],
            url = fields[4],
            tag = fields[5],
            branch = fields[6],
            file = fields[7],
            dir = fields[8],
            kind = fields[9],
            immutableCommit = fields[9] == "git" and fields[10] or nil,
            archiveSha256 = fields[9] == "archive" and fields[10] or nil,
            rockArchiveSha256 = fields[9] == "rock" and fields[10] or nil
        }
        assert(row.name ~= "" and row.version ~= "" and row.url ~= "", "incomplete source trace identity")
        assert((row.kind == "git" and row.immutableCommit and #row.immutableCommit == 40)
            or (row.kind == "archive" and row.archiveSha256 and #row.archiveSha256 == 64)
            or (row.kind == "rock" and row.rockArchiveSha256 and #row.rockArchiveSha256 == 64),
            "invalid immutable source identity for " .. row.name .. "-" .. row.version)
        local key = row.name .. "\0" .. row.version
        local previous = by_key[key]
        if previous then
            assert(previous.kind == row.kind
                and previous.immutableCommit == row.immutableCommit
                and previous.archiveSha256 == row.archiveSha256
                and previous.rockArchiveSha256 == row.rockArchiveSha256
                and previous.url == row.url,
                "source identity changed during one build for " .. row.name .. "-" .. row.version)
        else
            by_key[key] = row
        end
        table.insert(rows, row)
    end
    -- APISIX itself is cloned by the product build from source.lock, not
    -- downloaded by LuaRocks. Add that independently pinned root source so
    -- the installed apisix rock has the same provenance coverage as its deps.
    local source_lock_file = assert(io.open("/usr/share/forge/source.lock", "r"))
    local source_lock, _, decode_error = json.decode(source_lock_file:read("*a"))
    source_lock_file:close()
    assert(source_lock and source_lock.source and source_lock.source.repository
        and source_lock.source.tag and source_lock.source.commit,
        "invalid APISIX product source.lock: " .. tostring(decode_error))
    assert(source_lock.source.commit:lower() == apisix_commit:lower(),
        "APISIX product source.lock commit does not match the checked-out source")
    local root_row = {
        sequence = #rows + 1,
        name = "apisix",
        version = "master-0",
        protocol = "git",
        url = source_lock.source.repository,
        tag = source_lock.source.tag,
        branch = "",
        file = "",
        dir = "",
        kind = "git",
        immutableCommit = apisix_commit:lower(),
        resolution = "product-source-lock"
    }
    local root_key = root_row.name .. string.char(0) .. root_row.version
    assert(not by_key[root_key], "APISIX root source was unexpectedly traced as a LuaRocks dependency")
    table.insert(rows, root_row)
    by_key[root_key] = root_row

    assert(#rows > 0, "LuaRocks source-fetch trace is empty")
    return rows, by_key
end

local source_fetches, source_fetch_by_key = read_source_fetches()

local function read_inventory()
    local rows, versions = {}, {}
    local pipe = assert(io.popen("find " .. quote(root .. "/lib/luarocks/rocks-5.1") .. " -mindepth 2 -maxdepth 2 -type d -print"))
    for path in pipe:lines() do
        local name, version = path:match("/rocks%-5%.1/([^/]+)/([^/]+)$")
        if name and version then
            versions[name] = versions[name] or {}
            table.insert(versions[name], version)
            table.insert(rows, { name = name, version = version })
        end
    end
    assert(pipe:close())
    table.sort(rows, function(a, b)
        if a.name == b.name then return vers.parse_version(a.version) < vers.parse_version(b.version) end
        return a.name < b.name
    end)
    return rows, versions
end

local runtime_provided = {
    -- LuaJIT ships the LuaBitOp-compatible "bit" module in the VM itself.
    luabitop = { version = "bundled", reason = "LuaJIT built-in bit module" }
}

local function read_resolver_trace()
    local edges, events = {}, {}
    local tab = string.char(9)
    for line in io.lines(trace_path) do
        local fields = {}
        for field in (line .. tab):gmatch("(.-)" .. tab) do
            fields[#fields + 1] = field
        end
        assert(#fields == 7, "malformed LuaRocks resolver trace row (expected 7 tab-separated fields): " .. line)
        local parent, parent_version, kind, name, selected, provider, constraint =
            fields[1], fields[2], fields[3], fields[4], fields[5], fields[6], fields[7]
        assert(kind == "dependencies" or kind == "build_dependencies", "unknown dependency kind: " .. kind)
        local event = {
            sequence = #events + 1,
            parent = parent,
            parentVersion = parent_version,
            kind = kind,
            name = name,
            selectedVersion = selected,
            provider = provider,
            constraint = constraint
        }
        table.insert(events, event)
        local key = parent .. "\0" .. parent_version
        edges[key] = edges[key] or { dependencies = {}, buildDependencies = {} }
        local target = kind == "dependencies" and edges[key].dependencies or edges[key].buildDependencies
        table.insert(target, { name = name, version = selected, provider = provider, constraint = constraint })
    end
    assert(#events > 0, "LuaRocks resolver trace is empty")
    return edges, events
end

local resolver_edges, resolver_events = read_resolver_trace()

local rocks, installed = read_inventory()
local installed_pairs = {}
for _, item in ipairs(rocks) do
    installed_pairs[item.name .. "\0" .. item.version] = true
end
local installed_parent_events, superseded_parent_events, unavailable_selections = 0, 0, 0
for _, event in ipairs(resolver_events) do
    event.parentPresentInFinalInventory = installed_pairs[event.parent .. "\0" .. event.parentVersion] or false
    if event.parentPresentInFinalInventory then
        installed_parent_events = installed_parent_events + 1
    else
        superseded_parent_events = superseded_parent_events + 1
    end
    event.selectedPresentInFinalInventory = event.provider == "apisix-runtime"
        or installed[event.name] and (function()
            for _, version in ipairs(installed[event.name]) do
                if version == event.selectedVersion then return true end
            end
            return false
        end)() or false
    if event.provider == "rock" and not event.selectedPresentInFinalInventory then
        unavailable_selections = unavailable_selections + 1
    end
end
local output = {
    schemaVersion = 5,
    kind = "resolved-dependency-graph",
    note = "Resolver choices, immutable source identities and a deterministic topological replay plan are captured. External build-input pins and an executed network-disabled clean replay are still required before this becomes a reproducibility lock.",
    runtime = { luaVersion = "5.1", interpreter = "OpenResty LuaJIT", provider = "apisix-runtime" },
    sourceFetches = source_fetches,
    resolver = {
        source = "instrumented-luarocks-3.13.0",
        edgeCount = #resolver_events,
        installedParentEventCount = installed_parent_events,
        supersededParentEventCount = superseded_parent_events,
        unavailableSelectionCount = unavailable_selections,
        events = resolver_events
    },
    rocks = {}
}

for _, item in ipairs(rocks) do
    local rockspec_path = root .. "/lib/luarocks/rocks-5.1/" .. item.name .. "/" .. item.version .. "/" .. item.name .. "-" .. item.version .. ".rockspec"
    local rockspec, err = fetch.load_local_rockspec(rockspec_path, true)
    assert(rockspec, "cannot parse " .. rockspec_path .. ": " .. tostring(err))
    local source = rockspec.source or {}
    local source_fetch = assert(source_fetch_by_key[item.name:lower() .. "\0" .. item.version],
        "no fetch-time source identity for installed rock " .. item.name .. "-" .. item.version)
    local source_pin = {
        immutableCommit = source_fetch.immutableCommit,
        archiveSha256 = source_fetch.archiveSha256,
        rockArchiveSha256 = source_fetch.rockArchiveSha256,
        resolution = source_fetch.resolution or (source_fetch.kind == "rock" and "captured-source-rock-sha256" or "captured-during-luarocks-fetch")
    }
    local entry = {
        name = item.name,
        version = item.version,
        rockspec = "lib/luarocks/rocks-5.1/" .. item.name .. "/" .. item.version .. "/" .. item.name .. "-" .. item.version .. ".rockspec",
        source = {
            url = source.url,
            protocol = source.protocol,
            tag = source.tag,
            branch = source.branch,
            md5 = source.md5,
            sha256 = source.sha256,
            file = source.file,
            dir = source.dir,
            immutableCommit = source_pin.immutableCommit,
            archiveSha256 = source_pin.archiveSha256,
            rockArchiveSha256 = source_pin.rockArchiveSha256,
            resolution = source_pin.resolution
        },
        rockspecSha256 = file_digest(rockspec_path, "sha256sum"),
        buildType = (rockspec.build and rockspec.build.type) or "builtin",
        dependencies = {},
        buildDependencies = {},
        externalDependencies = rockspec.external_dependencies or {},
        rocksProvided = rockspec.rocks_provided or {}
    }
    local exact_edges = resolver_edges[item.name .. "\0" .. item.version] or { dependencies = {}, buildDependencies = {} }
    entry.dependencies = exact_edges.dependencies
    entry.buildDependencies = exact_edges.buildDependencies
    table.sort(entry.dependencies, function(a, b)
        if a.name == b.name then return a.version < b.version end
        return a.name < b.name
    end)
    table.insert(output.rocks, entry)
end


-- Build a deterministic topological replay plan from every exact source fetch.
-- This includes source versions selected during resolution but later superseded
-- and therefore absent from the final installed inventory.
local replay_by_key, replay_nodes = {}, {}
for _, source in ipairs(source_fetches) do
    local key = source.name .. "\0" .. source.version
    assert(not replay_by_key[key], "duplicate replay source identity: " .. source.name .. "-" .. source.version)
    local edges = resolver_edges[key] or { dependencies = {}, buildDependencies = {} }
    local node = {
        name = source.name,
        version = source.version,
        source = source,
        dependencies = edges.dependencies,
        buildDependencies = edges.buildDependencies,
        finalInventory = installed_pairs[key] or false,
        indegree = 0,
        dependents = {}
    }
    replay_by_key[key] = node
    table.insert(replay_nodes, node)
end

for _, node in ipairs(replay_nodes) do
    for _, group in ipairs({ node.dependencies, node.buildDependencies }) do
        for _, dependency in ipairs(group) do
            if dependency.provider == "rock" then
                local key = dependency.name .. "\0" .. dependency.version
                local prerequisite = assert(replay_by_key[key],
                    "replay source identity missing for dependency " .. dependency.name .. "-" .. dependency.version)
                node.indegree = node.indegree + 1
                table.insert(prerequisite.dependents, node)
            end
        end
    end
end

local ready, replay_order = {}, {}
for _, node in ipairs(replay_nodes) do
    if node.indegree == 0 then table.insert(ready, node) end
end
local function replay_less(a, b)
    if a.name == b.name then return vers.parse_version(a.version) < vers.parse_version(b.version) end
    return a.name < b.name
end
while #ready > 0 do
    table.sort(ready, replay_less)
    local node = table.remove(ready, 1)
    table.insert(replay_order, node)
    for _, dependent in ipairs(node.dependents) do
        dependent.indegree = dependent.indegree - 1
        if dependent.indegree == 0 then table.insert(ready, dependent) end
    end
end
assert(#replay_order == #replay_nodes,
    "dependency graph contains a cycle or an unresolved replay source")

local lock_root = assert(arg[6], "missing native lock output directory")
assert(fs.make_dir(lock_root), "cannot create native lock output directory " .. lock_root)

local function serialize_dependency_map(dependencies)
    local sorted = {}
    for _, dependency in ipairs(dependencies) do table.insert(sorted, dependency) end
    table.sort(sorted, function(a, b) return a.name < b.name end)
    local lines, seen = { "{" }, {}
    for _, dependency in ipairs(sorted) do
        assert(not seen[dependency.name], "duplicate dependency name in native lock: " .. dependency.name)
        seen[dependency.name] = true
        table.insert(lines, "    [" .. string.format("%q", dependency.name) .. "] = " .. string.format("%q", dependency.version) .. ",")
    end
    table.insert(lines, "}")
    return table.concat(lines, "\n")
end

output.replay = {
    sourceCount = #replay_order,
    finalInventoryCount = #rocks,
    transientSourceCount = #replay_order - #rocks,
    rocks = {}
}

for order, node in ipairs(replay_order) do
    local relative = node.name .. "/" .. node.version .. "/luarocks.lock"
    local directory = lock_root .. "/" .. node.name .. "/" .. node.version
    assert(fs.make_dir(directory), "cannot create native lock directory " .. directory)
    local lock_file = assert(io.open(directory .. "/luarocks.lock", "w"))
    lock_file:write("return {\n")
    lock_file:write("  dependencies = " .. serialize_dependency_map(node.dependencies) .. ",\n")
    lock_file:write("  build_dependencies = " .. serialize_dependency_map(node.buildDependencies) .. ",\n")
    lock_file:write("}\n")
    assert(lock_file:close())
    local entry = {
        order = order,
        name = node.name,
        version = node.version,
        source = node.source,
        dependencies = node.dependencies,
        buildDependencies = node.buildDependencies,
        finalInventory = node.finalInventory,
        nativeLock = "locks/" .. relative
    }
    table.insert(output.replay.rocks, entry)
    local installed_item = nil
    for _, item in ipairs(output.rocks) do
        if item.name == node.name and item.version == node.version then installed_item = item; break end
    end
    if installed_item then
        installed_item.nativeLock = entry.nativeLock
        entry.rockspec = installed_item.rockspec
        entry.rockspecSha256 = installed_item.rockspecSha256
    end
end

io.write(json.encode(output, { indent = true, keyorder = { "schemaVersion", "kind", "note", "runtime", "sourceFetches", "resolver", "rocks", "name", "version", "rockspec", "rockspecSha256", "source", "url", "protocol", "tag", "branch", "md5", "sha256", "file", "dir", "immutableCommit", "archiveSha256", "resolution", "buildType", "dependencies", "buildDependencies", "externalDependencies", "rocksProvided", "constraints", "op", "noUpgrade", "selected", "reason", "provider" } }), "\n")
