// Helios repairs Forge and Fabric downloads in a shared cache. Install the
// enabled set in the instance so the loader and the player see the same jars.
const fs     = require('fs-extra')
const path   = require('path')
const crypto = require('crypto')

// What the launcher put into mods/ and coremods/ last time, per instance.
const MANIFEST = '.meridian-mods.json'
const MOD_DIRS = ['mods', 'coremods']

function walk(modules, fn){
    for(const m of modules){
        fn(m)
        if(m.subModules.length > 0){
            walk(m.subModules, fn)
        }
    }
}

function md5(file){
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('md5')
        fs.createReadStream(file).on('error', reject).on('data', d => hash.update(d)).on('end', () => resolve(hash.digest('hex')))
    })
}

function underModDirs(rel){
    return MOD_DIRS.some(d => rel.startsWith(d + '/'))
        && !rel.includes('\\') && rel.split('/').every(part => part && part !== '.' && part !== '..')
}

async function readManifest(gameDir){
    const data = await fs.readJson(path.join(gameDir, MANIFEST)).catch(err => {
        if(err.code !== 'ENOENT') throw err
        return []
    })
    // Older launchers tracked only File modules.
    return Array.isArray(data) ? { files: data, installed: [] } : data
}

// Already shown as required/optional mods, never as removable drop-ins.
exports.installedNames = async function(gameDir){
    return new Set((await readManifest(gameDir)).installed)
}

async function install(mod, file, owned){
    const expected = mod.rawModule.artifact.MD5?.toLowerCase()
    if(await fs.pathExists(file)){
        if(expected && await md5(file) === expected) return
        if(!owned) throw new Error(`A different mod already exists at ${file}`)
    }
    const temp = file + '.' + crypto.randomUUID() + '.tmp'
    try {
        await fs.copyFile(mod.getPath(), temp, fs.constants.COPYFILE_FICLONE)
        if(expected && await md5(temp) !== expected){
            throw new Error(`Mod failed verification: ${path.basename(file)}`)
        }
        await fs.rename(temp, file)
    } finally {
        await fs.rm(temp, { force: true })
    }
}

exports.clean = async function(server, gameDir, logger, enabled){
    const delivered = new Set()
    const packMods = new Set()
    walk(server.modules, m => {
        const raw = m.rawModule
        if(raw.type === 'File'){
            const rel = path.relative(gameDir, m.getPath()).split(path.sep).join('/')
            if(underModDirs(rel)){
                delivered.add(rel)
            }
        } else if(['ForgeMod', 'LiteMod', 'FabricMod'].includes(raw.type) && raw.artifact.MD5){
            packMods.add(raw.artifact.MD5.toLowerCase())
        }
    })

    const remove = new Set()
    const manifestFile = path.join(gameDir, MANIFEST)
    const previous = await readManifest(gameDir)
    const owned = new Set(previous.files)
    const installed = []
    await fs.ensureDir(path.join(gameDir, 'mods'))
    for(const mod of enabled){
        const name = path.basename(mod.getPath())
        const rel = 'mods/' + name
        if(delivered.has(rel)) throw new Error(`Duplicate pack mod: ${name}`)
        await install(mod, path.join(gameDir, rel), owned.has(rel))
        delivered.add(rel)
        installed.push(name)
    }
    for(const rel of owned){
        if(typeof rel === 'string' && underModDirs(rel) && !delivered.has(rel)){
            remove.add(rel)
        }
    }

    const version = server.rawServer.minecraftVersion
    for(const dir of ['mods', `mods/${version}`]){
        const entries = await fs.readdir(path.join(gameDir, dir), { withFileTypes: true }).catch(() => [])
        for(const e of entries){
            const rel = `${dir}/${e.name}`
            if(!e.isFile() || !/\.jar$/i.test(e.name) || delivered.has(rel) || remove.has(rel)){
                continue
            }
            if(packMods.has(await md5(path.join(gameDir, rel)).catch(() => null))){
                remove.add(rel)
            }
        }
    }

    let removed = 0
    for(const rel of remove){
        const file = path.join(gameDir, ...rel.split('/'))
        if(await fs.pathExists(file)){
            await fs.unlink(file)
            logger.info(`Removed ${rel}: no longer part of the pack.`)
            removed++
        }
    }
    await fs.writeJson(manifestFile + '.tmp', { files: [...delivered].sort(), installed })
    await fs.rename(manifestFile + '.tmp', manifestFile)
    return removed
}
