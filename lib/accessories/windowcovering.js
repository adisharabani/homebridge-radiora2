let Characteristic, Service;
const DELTA_MS = 100;
// Shade motor timing, measured on the living room shutters (16 Dec 2026, timed straight over
// Lutron telnet): from rest the motor needs ~0.2 s before it moves (0.15 s pulses are silent),
// reversing a running motor costs ~0.7 s, and the slats then turn closed -> fully open in ~1.35 s
// (0.9 s = ~50%, 1.3 s = ~80%, 1.5 s = fully open).
const MOTOR_START_MS = 150; // short pulses: 7 x 0.24 s from closed = ~44% (16 Dec 2026)
const MOTOR_REVERSE_MS = 700;
const TILT_TIME_S = 1.35;

module.exports = class WindowCovering {

    constructor(log, config, accessory, radiora2, homebridge, storage) {
        Characteristic = homebridge.hap.Characteristic;
        Service = homebridge.hap.Service;
        this.accessory = accessory;
        this.log = log;
        this.radiora2 = radiora2;
        this.config = config;
        // Condition vars: prefix before "?" can be a single id or list separated by "&&" (e.g. "123" or "123&&456&&789")
        const conditionPrefix = (this.config.keypadHookData?.match(/^([^?]+)\?/) || [])[1];
        this.conditionVars = conditionPrefix
            ? conditionPrefix.split("&&").map((s) => parseInt(s.trim(), 10)).filter((n) => !isNaN(n))
            : [];
        this.conditionVarValues = {}; // sysvar id -> value; avoid when any is != 0
        this.avoid = false;
        this.keypadData = this.config.keypadHookData ? this.config.keypadHookData.replace(/^.*?\?/, "").replace(/[^\d,;]/g,"").split(";").map((x)=>x.split(",").map(parseFloat)) : []

        // Tilt     
        if (this.config.blind) {
            // Vertical
            if (this.config.tilt == "vertical") {
                this.currentTiltAngleCharacteristic = Characteristic.CurrentVerticalTiltAngle;
                this.targetTiltAngleCharacteristic = Characteristic.TargetVerticalTiltAngle;
            } else {
                this.currentTiltAngleCharacteristic = Characteristic.CurrentHorizontalTiltAngle;
                this.targetTiltAngleCharacteristic = Characteristic.TargetHorizontalTiltAngle;
            }
        }

        this.storage = storage;
        this.storage.getItem('level-'+this.config.id).then(level => {this.level = level || 0}).catch(err=> {this.level=0}).finally(()=> {
            this.storage.getItem('tilt-'+this.config.id).then(tilt => {this.tilt = tilt || 0}).catch(err=> {this.tilt=0}).finally(()=> {
               this.stopSimulatedDimmer(false)
            });
        });
        
        this.accessory
            .getService(Service.AccessoryInformation)
                .setCharacteristic(Characteristic.Manufacturer, "Lutron")
                .setCharacteristic(Characteristic.Model, this.config.model)
                .setCharacteristic(Characteristic.SerialNumber, this.config.serial);
        this.setupListeners();
        this.movementTimer;
    }

    setupListeners() {
        // Target Position
        this.accessory
            .getService(Service.WindowCovering)
            .getCharacteristic(Characteristic.TargetPosition)
            .on('set', this.setTargetPosition.bind(this));

        // Hold Position
        this.accessory
            .getService(Service.WindowCovering)
            .getCharacteristic(Characteristic.HoldPosition)
            .on('set', this.setHoldPosition.bind(this));

        // Tilt
        if (this.config.blind) {
            this.accessory
               .getService(Service.WindowCovering)
               .getCharacteristic(this.targetTiltAngleCharacteristic)
               .on('set', this.setTargetTilt.bind(this));
        }

        // Closed
        this.radiora2.on("off", function (integrationId) {
            // Is this for us?
            if (integrationId == this.config.id) {
                this.log.debug(`[${this.config.name}] Closed`);
                this.log.debug(`[${this.config.name}] Closed Aborted`);
                return;
                this.accessory
                    .getService(Service.WindowCovering)
                    .getCharacteristic(Characteristic.TargetPosition)
                    .updateValue(0);
                if (this.movementTimer) {
                    clearTimeout(this.movementTimer);
                }
                this.movementTimer = setTimeout(() => {
                    this.accessory
                        .getService(Service.WindowCovering)
                        .getCharacteristic(Characteristic.CurrentPosition)
                        .updateValue(0);
                        this.level = 0;
                        this.storage.setItem('level-'+this.config.id, this.level); 
                }, 1000);
                
            }
        }.bind(this));

        // Level
        this.radiora2.on("level", function (integrationId, level) {
            // Is this for us?
            if (integrationId == this.config.id) {
                if (this.config.estimatedTime !== undefined) return;
                this.log.debug(`[${this.config.name}] RadioRA2 Set to ${level}%`);
                this.accessory
                    .getService(Service.WindowCovering)
                    .getCharacteristic(Characteristic.TargetPosition)
                    .updateValue(level);
                if (this.movementTimer) {
                    clearTimeout(this.movementTimer);
                }

                this.movementTimer = setTimeout(() => {
                    this.accessory
                        .getService(Service.WindowCovering)
                        .getCharacteristic(Characteristic.CurrentPosition)
                        .updateValue(level);
                        this.level = level;
                        this.storage.setItem('level-'+this.config.id, this.level); 
                }, 1000);
            }
        }.bind(this));

        // tilt
        this.radiora2.on("tilt", function (integrationId, level) {
            // Is this for us?
            if (integrationId == this.config.id) {
                if (this.config.blind) {
                    this.log.debug(`[${this.config.name}] Tilt set to ${level}%`);
                    this.accessory
                        .getService(Service.WindowCovering)
                        .getCharacteristic(this.currentTiltAngleCharacteristic)
                        .updateValue((level * 1.8) - 90);
                }
            }
        }.bind(this));

        // done moving
        this.radiora2.on("moving", function (integrationId, state) {
            // Is this for us?
            if (integrationId == this.config.id) {
                if (this.movementTimer) {
                    clearTimeout(this.movementTimer);
                }
                if (state == 0) {
                    this.log.debug(`[${this.config.name}] Moving up`);
                    this.accessory
                        .getService(Service.WindowCovering)
                        .getCharacteristic(Characteristic.PositionState)
                        .updateValue(Characteristic.PositionState.INCREASING);
                } else if (state == 1) {
                    this.log.debug(`[${this.config.name}] Moving down`);
                    this.accessory
                        .getService(Service.WindowCovering)
                        .getCharacteristic(Characteristic.PositionState)
                        .updateValue(Characteristic.PositionState.DECREASING);
                } else if (state == 2) {
                    this.log.debug(`[${this.config.name}] Finished moving`);
                    this.accessory
                        .getService(Service.WindowCovering)
                        .getCharacteristic(Characteristic.PositionState)
                        .updateValue(Characteristic.PositionState.STOPPED);
                    this.accessory
                        .getService(Service.WindowCovering)
                        .getCharacteristic(Characteristic.CurrentPosition)
                        .updateValue(this.accessory.getService(Service.WindowCovering).getCharacteristic(Characteristic.TargetPosition).value);
                }
            }
        }.bind(this));

        this.accessory
            .getService(Service.WindowCovering)
            .getCharacteristic(Characteristic.PositionState)
            .updateValue(Characteristic.PositionState.STOPPED);

        // Request State
        this.radiora2.queryOutputState(this.config.id);
        if (this.config.blind) {
            this.radiora2.queryOutputTilt(this.config.id);
        }

	// Control covers via keypads
        this.radiora2.on("buttonAction", function(integrationId, buttonId, action) {
	    // Is this for us?
            if (action == 3 && this.keypadData.some(([keypad,lower,raise])=>integrationId==keypad && buttonId == raise)) {
                this.log.info(`[${this.config.name}]   --->   3up`);
                if (this.direction == 2) {
                    this.stopSimulatedDimmer(true)
	        } else {
                    this.setSimulatedDimmer(100, 100, true);
                }
            } else if (action == 3 && this.keypadData.some(([keypad,lower,raise])=>integrationId==keypad && buttonId == lower)) {
                this.log.info(`[${this.config.name}]   --->   3down`);
                if (this.direction == 3) {
                    this.stopSimulatedDimmer(true)
                } else {
                    this.setSimulatedDimmer(0,0,true);
                }
            } else if (this.config.blind && action == 4 && this.keypadData.some(([keypad,lower,raise])=>integrationId==keypad && (buttonId == lower || buttonId == raise))) {
		    // handle jog latch
                    this.hold = false;
            }
        }.bind(this));

        if (this.conditionVars.length > 0) {
            this.radiora2.on("sysvar", function(sysvar, value) {
                if (this.conditionVars.includes(Number(sysvar))) {
                    this.conditionVarValues[sysvar] = value;
                    this.avoid = this.conditionVars.some((id) => {
                        const v = this.conditionVarValues[id];
                        return v != 0;
                    });
                    this.log.info(`[${this.config.name}] conditional sysvar ${sysvar} updated to ${value}; avoid=${this.avoid}`);
                }
            }.bind(this));
            this.conditionVars.forEach((id) => this.radiora2.querySysVarState(id));
        }
    }

    setTargetPosition(level, callback) {
        this.log.debug(`[${this.config.name}] setTargetPosition called with level: ${level}`);
        if (this.avoid) {
            this.log.info(`[${this.config.name}] setTargetPosition aborted due to its conditional var`);
            callback(null);
            return;
        }
        setTimeout(function() {
            if (this.config.estimatedTime !== undefined) {
                // Fully open / closed includes the slats, as from a keypad: it always runs the motor to that
                // end, even if the estimate says it is there. A tilt asked for
                // as well (a scene sets both together) wins.
                const tiltAsked = this.target_tilt !== undefined || Date.now() - (this.tiltAskedAt || 0) < 300;
                const end = this.config.blind && (level == 100 || level == 0) && !tiltAsked;
                this.setSimulatedDimmer(level, end ? level : undefined, true);
            } else {
                this.radiora2.setDimmer(this.config.id, level);
            }
            callback(null);
        }.bind(this),100);
    }

    // Each tilt step is counted ahead for the next 0.1 s. When the motor is stopped or reversed
    // part-way through that 0.1 s, take back the part that did not happen.
    unwindTiltStep() {
        if (this.stepAt === undefined) return;
        // a part-step's motion is all at the end of its 0.1 s
        const left = Math.min(1, (DELTA_MS - (Date.now() - this.stepAt)) / (DELTA_MS * (this.stepFrac || 1)));
        if (left > 0) this.tilt = Math.min(Math.max(this.tilt - this.stepSign * this.stepSize * left, 0), 100);
        this.stepAt = undefined;
    }

    stopSimulatedDimmer(control_motors) {
        this.unwindTiltStep();
        this.log.info(`[${this.config.name}] Stopping simulated dimmer`);
        const motorDirection = this.direction;
        this.direction = 0;
        const isOpen = this.level == 100 && (!this.config.blind || this.tilt == 100);
        const isClosed = this.level == 0 && (!this.config.blind || this.tilt == 0);
        if (control_motors) {
            // At a fully open / closed end the motor keeps running for 2 more seconds. Remember which
            // way, so a click in the other direction during that time is handled as a reversal.
            clearTimeout(this.stop_timeout);
            if (motorDirection) this.motorDirection = motorDirection;
            this.stop_timeout = setTimeout(() => {
                this.motorDirection = 0;
                this.radiora2.stopMoving(this.config.id);
                this.log.info(`[${this.config.name}] Engine Stopped`);
            }, isOpen || isClosed ? 2000 : 0); // mid-way: stop at once (every 10 ms is ~0.7% of tilt)
        }
        clearInterval(this.estimator);
        this.moveToken = undefined; // cancel an estimator start still waiting on the queue
        this.finishing = false;
        this.target_level = undefined
        this.target_tilt = undefined
        this.estimator = undefined
        this.accessory
                    .getService(Service.WindowCovering)
                    .getCharacteristic(Characteristic.CurrentPosition)
                    .updateValue(this.level);
        this.accessory
                    .getService(Service.WindowCovering)
                    .getCharacteristic(Characteristic.TargetPosition)
                    .updateValue(this.level);
        this.storage.setItem('level-'+this.config.id, this.level); 
        if (this.config.blind) {
            this.accessory
                        .getService(Service.WindowCovering)
                        .getCharacteristic(this.currentTiltAngleCharacteristic)
                        .updateValue(this.tilt * 1.8 - 90);
            this.accessory
                        .getService(Service.WindowCovering)
                        .getCharacteristic(this.targetTiltAngleCharacteristic)
                        .updateValue(this.tilt * 1.8 - 90);
            this.storage.setItem('tilt-'+this.config.id, this.tilt); 
        }
        this.accessory
            .getService(Service.WindowCovering)
            .getCharacteristic(Characteristic.PositionState)
            .updateValue(Characteristic.PositionState.STOPPED);
        this.log.debug(`[${this.config.name}] Stopped simulated dimmer: level ${this.level}, tilt ${this.tilt}`);
    }

    setSimulatedDimmer(target_level, target_tilt, control_motors) {
        if (this.avoid) {
            this.log.info(`[${this.config.name}] setSimulatedDimmer aborted due to its conditional var. Params: target_level=${target_level}, target_tilt=${target_tilt}, control_motors=${control_motors}`);
            return;
        }
        // Already in estimator loop and this is a tilt-only update (e.g. from setTargetTilt): just update target tilt and let current estimator continue
        /*if (this.estimator != undefined) {
          if (target_level === undefined && target_tilt !== undefined) {
            this.target_tilt = target_tilt;
            this.log.debug(`[${this.config.name}] setSimulatedDimmer: estimator running, updating target_tilt only to ${target_tilt}`);
            if (this.config.blind) {
                // this.accessory
                //     .getService(Service.WindowCovering)
                //     .getCharacteristic(this.targetTiltAngleCharacteristic)
                //     .updateValue(this.target_tilt * 1.8 - 90);
            }
            return;
          } else {
            this.log.debug(`[${this.config.name}] stopped while moving`);
            this.stopSimulatedDimmer(control_motors); 
            return
          }
        }*/
        this.log.debug(`[${this.config.name}] set Simulated Dimmer: level ${this.level}->${target_level}, tilt: ${this.tilt}->${target_tilt}, control_motors: ${control_motors}`);
        if (target_level !== undefined) this.target_level = target_level;
        if (target_tilt !== undefined) this.target_tilt = target_tilt;
        if (this.target_level === undefined) this.target_level = this.level;

	// Timing variables
        const delta_ms = 100;
        const delta = 100 / (this.config.estimatedTime / (delta_ms / 1000.0));
        const delta_tilt = 100 / (TILT_TIME_S / (delta_ms / 1000.0));
        var skip = 0

        // Find direction
        var direction = 0;
        if ((this.target_level !== undefined) && (this.target_level > this.level)) {
            direction = 2 // Open
        } else if ((this.target_level !== undefined) && (this.target_level < this.level)) {
            direction = 3 // Close
        } else if ((this.target_tilt !== undefined) && this.config.blind) {
            // Only change the tilt
            if (this.target_tilt > this.tilt) {
                direction = 2 // Open
            } else if (this.target_tilt < this.tilt) {
                direction = 3 // Close
            }
        }
	if (direction == 0) {
		if ((this.target_level == 100) && (!this.config.blind || (target_tilt == 100))) {
			direction = 2 // Open
		}
		if ((this.target_level == 0) && (!this.config.blind || (target_tilt == 0))) {
			direction = 3 // Close
		}
	}

	if (direction == 0 && this.estimator == undefined) {
            this.log.debug(`[${this.config.name}] No need to move`);
		this.direction = 0
		this.target_level = undefined
		this.target_tilt = undefined
		return;
        }

	// Already moving this way (e.g. the Home app slider sends several targets while dragged): keep
	// the running estimate going with the new target instead of restarting it, which would wait out
	// the motor start delay again although the motor is already moving.
	if ((this.estimator != undefined || this.moveToken) && !this.finishing && direction == this.direction) {
            this.log.debug(`[${this.config.name}] already moving ${direction}: new target level ${this.target_level}, tilt ${this.target_tilt}`);
            this.hold = true;
            return;
	}

	// if currently running in the other direction stop
	if (this.estimator != undefined && this.target_level != this.level && direction != this.direction) {
            this.log.debug(`[${this.config.name}] stopped while moving ${direction}!=${this.direction}`);
            this.stopSimulatedDimmer(control_motors); 
            return
	}

        this.log.debug(`[${this.config.name}] estimator=${this.estimator!=undefined}; target_level=${this.target_level}; level=${this.level}; direction=${this.direction} (${direction})`);
        this.hold = true;
        clearTimeout(this.stop_timeout);
        clearInterval(this.estimator)
        this.unwindTiltStep();

        // The motor may still be running although the estimator has finished (the 2 seconds of
        // extra run at a fully open / closed end): reversing it then needs the same delay.
        const running = this.direction || this.motorDirection || 0;
        const reversing = running && direction != running;
        if (reversing) this.log.debug(`[${this.config.name}] reversing a running motor (${running}->${direction})`);
        this.motorDirection = 0;
        // Nothing moves until the motor gets going (see MOTOR_START_MS / MOTOR_REVERSE_MS). A one-click
        // jog tilts ~50% either way: 0.9 s from rest, 1.4 s when reversing a running motor.
        // Each estimator step counts the motion of the 0.1 s that follows it, so the first step
        // comes on the tick at which the motor starts moving.
        const delay = running == direction ? 0 : (reversing ? MOTOR_REVERSE_MS : MOTOR_START_MS); // no delay if it is already running this way
        skip = 0;
	var jog = reversing ? Math.round(1400/delta_ms) : Math.round(900/delta_ms); 
	this.direction = direction;

        //this.log.info(`[${this.config.name}] TARGET: ${this.target_level};${this.target_tilt}`);

        // if (this.config.blind && this.target_tilt != undefined) {
        //     this.accessory
        //     .getService(Service.WindowCovering)
        //     .getCharacteristic(this.targetTiltAngleCharacteristic)
        //     .updateValue(this.target_tilt * 1.8 - 90);
        // }

        this.accessory
        .getService(Service.WindowCovering)
        .getCharacteristic(Characteristic.PositionState)
        .updateValue(direction==2 ? Characteristic.PositionState.INCREASING : Characteristic.PositionState.DECREASING);
 
        // Start estimating only once the motor command has actually been sent (the command queue
        // can be backed up when a scene controls many devices). The token drops a stale start if
        // another call superseded this one while its command was still queued.
        const moveToken = this.moveToken = {};
        const startEstimator = () => {
        if (this.moveToken !== moveToken) return;
        this.log.debug(`[${this.config.name}] motor command sent, starting estimator`);
	this.iteration_index = 0;
        this.estimator = setInterval(() => {
	    this.iteration_index++;
            this.log.debug(`[${this.config.name}] ESTIMATOR[${this.iteration_index}]: level ${this.level}, tilt: ${this.tilt}`);
            // Push current position so Siri/Home can read it for "stop" (set target to current)
            if (this.iteration_index % 10 === 0) {
                this.accessory.getService(Service.WindowCovering).getCharacteristic(Characteristic.CurrentPosition).updateValue(this.level);
                // this.accessory.getService(Service.WindowCovering).getCharacteristic(Characteristic.TargetPosition).updateValue(this.target_level);
            }
            if (skip-- > 0) return; // skip to simulate delayed motor
            // Step N counts the motion from N to N+1 ticks; only the part after the motor delay.
            const frac = Math.min(Math.max(((this.iteration_index + 1) * delta_ms - delay) / delta_ms, 0), 1);
            if (frac == 0) return;
            if (this.iteration_index == jog && !this.hold) {
                this.log.info(`[${this.config.name}] JOG STOP`);
                this.stopSimulatedDimmer(control_motors); 
                return
            }
            const level_diff = this.target_level - this.level;
            const direction = Math.sign(level_diff);


            if (Math.abs(level_diff) > delta) {
                // First estimate change in tilt
                if (this.config.blind && (this.tilt != (direction > 0 ? 100 : 0) )) {
                    const before = this.tilt;
                    this.tilt = Math.min(Math.max(this.tilt + direction * delta_tilt * frac, 0 ), 100);
                    this.stepAt = Date.now(); this.stepSign = direction; this.stepSize = Math.abs(this.tilt - before); this.stepFrac = frac;
                    if (this.tilt == (direction > 0 ? 100 : 0)) {
            	       this.accessory
                        .getService(Service.WindowCovering)
                        .getCharacteristic(this.currentTiltAngleCharacteristic)
                        .updateValue(this.tilt * 1.8 - 90);
                    //    this.accessory
                    //     .getService(Service.WindowCovering)
                    //     .getCharacteristic(this.targetTiltAngleCharacteristic)
                    //     .updateValue(this.tilt * 1.8 - 90);
            	       this.storage.setItem('tilt-'+this.config.id, this.tilt); 
		    }
                // Then estimate change in level
                } else {
                    this.level += direction * delta;
                }
            } else {
                if (this.level != this.target_level) {
                    this.level = this.target_level;
                    this.storage.setItem('level-'+this.config.id, this.level); 
                    if (this.config.blind && (this.target_tilt !== undefined) && (this.target_tilt != this.tilt)) {
                        this.log.debug(`[${this.config.name}] Reverting engine's direction to get to the right tilt`);
                        this.direction = this.direction == 2 ? 3 : 2;
                        if (control_motors) this.radiora2.setOutput(this.config.id, this.direction); 
                        skip = Math.round(MOTOR_REVERSE_MS/delta_ms) - 1;
                        return;
                    }
                }

                if (this.config.blind) {
                    if (this.target_tilt !== undefined) {
                        const tilt_diff = this.target_tilt - this.tilt;
                        if (Math.abs(tilt_diff) > delta_tilt * frac) {
                            this.log.info(`[${this.config.name}] tilt ${this.tilt}`);
                            this.tilt += Math.sign(tilt_diff) * delta_tilt * frac;
                            this.stepAt = Date.now(); this.stepSign = Math.sign(tilt_diff); this.stepSize = delta_tilt * frac; this.stepFrac = frac;
                            return;
                        } else {
                            // Less than one step to go: let the motor run just that fraction of a
                            // step, then stop (a 3 degree change is ~0.02 s of motion, not 0.1 s).
                            const goal = this.target_tilt;
                            this.stepAt = undefined; // the part-step below is timed exactly
                            const finish = () => {
                                this.finishing = false;
                                this.tilt = goal;
                                this.storage.setItem('tilt-'+this.config.id, this.tilt); 
                                this.log.info(`[${this.config.name}] Tilt Set: ${this.tilt}`);
                                delete this.target_tilt;
                                this.log.info(`[${this.config.name}] Level Set: ${this.level}`);
                                this.stopSimulatedDimmer(control_motors);
                            };
                            const ms = Math.round((1 - frac) * delta_ms + Math.abs(tilt_diff) / delta_tilt * delta_ms);
                            if (ms < 5) { finish(); return; }
                            clearInterval(this.estimator); // stays set: the shade counts as moving
                            const token = this.moveToken;
                            this.finishing = true;
                            setTimeout(() => { if (this.moveToken === token) finish(); }, ms);
                            return;
                        }
                    }
                }
                this.log.info(`[${this.config.name}] Level Set: ${this.level}`);
                this.stopSimulatedDimmer(control_motors);
            }
       }, delta_ms);
        };

        if (this.direction && control_motors) {
            this.radiora2.setOutput(this.config.id, this.direction, undefined, undefined, undefined, startEstimator);
        } else {
            startEstimator();
        }


    }


    setHoldPosition(level, callback) {  
        this.log.debug(`[${this.config.name}] setHoldPosition called with level: ${level}`);
        setTimeout(function() {
            this.log.debug(`[${this.config.name}] setHoldPosition`);
            if (this.config.blind) {
                this.radiora2.stopLift(this.config.id);
                this.radiora2.stopTilt(this.config.id);
            } else {
                this.radiora2.stopMoving(this.config.id);
            }
            setTimeout(function() {this.stopSimulatedDimmer(true);}.bind(this),100) 
        }.bind(this),100);
        callback(null);
    }

    setTargetTilt(level,callback) {
       this.tiltAskedAt = Date.now();
       this.log.debug(`[${this.config.name}] setTargetTilt called with tilt level: ${level}`);
       if (this.config.tilt == "vertical") {
           this.setTargetVerticalTilt(level, callback);
       } else {
           this.setTargetHorizontalTilt(level, callback);
       }
       callback(null);
    }

    setTargetHorizontalTilt(level, callback) {
        if (this.avoid) {
            this.log.info(`[${this.config.name}] setTargetHorizontalTilt aborted due to its conditional var`);
            return;
        }
        this.log.debug(`[${this.config.name}] setTargetHorizontalTilt called with level: ${level}`);

        setTimeout(function() {
            if (this.config.estimatedTime !== undefined) {
               this.setSimulatedDimmer(undefined, (level + 90) / 1.8, true);
            } else {
               this.radiora2.setTilt(this.config.id, (level + 90) / 1.8, false);
               //this.radiora2.setTilt(this.config.id, (level + 90) / 1.8, true);
            }
        }.bind(this),100);
    }

    setTargetVerticalTilt(level, callback) {
        if (this.avoid) {
            this.log.info(`[${this.config.name}] setTargetVerticalTilt aborted due to its conditional var`);
            return;
        }
        this.log.debug(`[${this.config.name}] setTargetVerticalTilt called with level: ${level}`);

        setTimeout(function() {
            if (this.config.estimatedTime !== undefined) {
               this.setSimulatedDimmer(undefined, (level + 90) / 1.8, true);
            } else {
               this.radiora2.setTilt(this.config.id, (level + 90) / 1.8, true);
            }
        }.bind(this),100);
    }
}
