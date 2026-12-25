let Characteristic, Service;

module.exports = class Lightbulb {

    constructor(log, config, accessory, radiora2, homebridge) {
        Characteristic = homebridge.hap.Characteristic;
        Service = homebridge.hap.Service;
        this.accessory = accessory;
        this.log = log;
        this.radiora2 = radiora2;
        this.config = config;
        
        this.accessory
            .getService(Service.AccessoryInformation)
                .setCharacteristic(Characteristic.Manufacturer, "Lutron")
                .setCharacteristic(Characteristic.Model, this.config.model)
                .setCharacteristic(Characteristic.SerialNumber, this.config.serial);
        this.setupDimRange();
        this.setupListeners();
        this.onTimer = undefined;
    }

    // Optional dim range (dimmable lights only): HomeKit 0 = off, 1 = minlevel,
    // linear up to 99 = maxlevel, 100 = full power.
    setupDimRange() {
        this.range = null;
        if (!this.config.adjustable) return;
        const hasMin = this.config.minlevel !== undefined && this.config.minlevel !== null && this.config.minlevel !== '';
        const hasMax = this.config.maxlevel !== undefined && this.config.maxlevel !== null && this.config.maxlevel !== '';
        if (!hasMin && !hasMax) return;
        const clamp = (v) => Math.min(100, Math.max(0, Number(v)));
        let min = hasMin ? clamp(this.config.minlevel) : 1;
        let max = hasMax ? clamp(this.config.maxlevel) : 99;
        if (isNaN(min) || isNaN(max)) {
            this.log.warn("Ignoring invalid dim range " + this.config.minlevel + "-" + this.config.maxlevel, this.config.name);
            return;
        }
        if (min > max) [min, max] = [max, min];
        this.range = { min: min, max: max };
        this.lastSent = null; // { homekit, lutron } of the last level we set
        this.log.info("Dim range " + min + "%-" + max + "%", this.config.name);
    }

    // HomeKit brightness (0-100) -> Lutron level (0-100)
    toLutron(level) {
        level = Number(level);
        if (!this.range) return level;
        if (level <= 0) return 0;
        if (level >= 100) return 100;
        const { min, max } = this.range;
        const lutron = min + (Math.min(99, Math.max(1, level)) - 1) * (max - min) / 98;
        return Math.round(lutron * 100) / 100;
    }

    // Lutron level (0-100) -> HomeKit brightness (0-100)
    toHomeKit(level) {
        level = Number(level);
        if (!this.range) return level;
        if (level <= 0) return 0;
        // Our own command echoed back: keep the slider where it was put.
        if (this.lastSent && Math.abs(this.lastSent.lutron - level) < 0.5) return this.lastSent.homekit;
        if (level >= 100) return 100;
        const { min, max } = this.range;
        if (level <= min) return 1;
        if (level >= max) return 99;
        return Math.min(99, Math.max(1, Math.round(1 + (level - min) * 98 / (max - min))));
    }

    setDimmer(homekitLevel) {
        const lutron = this.toLutron(homekitLevel);
        if (this.range) {
            this.lastSent = { homekit: Number(homekitLevel), lutron: lutron };
            this.log.debug("Brightness " + homekitLevel + "% -> Lutron " + lutron + "%", this.config.name);
        }
        this.radiora2.setDimmer(this.config.id, lutron);
    }

    setupListeners() {
        // Power
        this.accessory
            .getService(Service.Lightbulb)
            .getCharacteristic(Characteristic.On)
            .on('set', this.setPower.bind(this));

        // Level Change
        if (this.config.adjustable) {
            this.accessory
                .getService(Service.Lightbulb)
                .getCharacteristic(Characteristic.Brightness)
                .on('set', this.setLevel.bind(this));
        }

        // Turned On
        this.radiora2.on("on", function (integrationId) {
            // Is this for us?
            if (integrationId == this.config.id) {
                this.log.debug("Turned ON", this.config.name);
                // On
                this.accessory
                    .getService(Service.Lightbulb)
                    .getCharacteristic(Characteristic.On)
                    .updateValue(true);
            }
        }.bind(this));

        // Turned Off
        this.radiora2.on("off", function (integrationId) {
            // Is this for us?
            if (integrationId == this.config.id) {
                this.log.debug("Turned OFF", this.config.name);
                // On
                this.accessory
                    .getService(Service.Lightbulb)
                    .getCharacteristic(Characteristic.On)
                    .updateValue(false);
            }
        }.bind(this));

        // Level
        this.radiora2.on("level", function (integrationId, level) {
            // Is this for us?
            if ((integrationId == this.config.id) && (this.config.adjustable)) {
                const homekitLevel = this.toHomeKit(level);
                this.log.debug("Brightness set to " + level + "%" + (this.range ? " (HomeKit " + homekitLevel + "%)" : ""), this.config.name);
                // Brightness
                this.accessory
                    .getService(Service.Lightbulb)
                    .getCharacteristic(Characteristic.Brightness)
                    .updateValue(homekitLevel);
            }
        }.bind(this));
        
        // Request State
        this.radiora2.queryOutputState(this.config.id);

    }
        
    setLevel(level, callback) {
        setTimeout(function() {
            if (this.onTimer) {
                clearTimeout(this.onTimer);
                this.onTimer = undefined;
            }
            this.setDimmer(level);
        }.bind(this),100)
        callback(null);
    }

    setPower(powerOn, callback) {
        if (powerOn){
            this.onTimer = setTimeout(function() {
                var onValue = 100;
                if (this.config.adjustable) {
                    onValue = this.config.onvalue || 100;
                    this.accessory
                        .getService(Service.Lightbulb)
                        .getCharacteristic(Characteristic.Brightness)
                        .updateValue(onValue);
                }
                this.setDimmer(onValue);
            }.bind(this),250);
        }
        else {
            this.setDimmer(0);
        }
        callback(null);
    }
}
