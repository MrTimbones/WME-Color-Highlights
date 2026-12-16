// ==UserScript==
// @name                WME Color Highlights
// @namespace           http://userscripts.org/users/419370
// @description         Adds colours to road segments to show their status
// @include             https://www.waze.com/*/editor*
// @include             https://www.waze.com/editor*
// @include             https://beta.waze.com/*
// @exclude             https://www.waze.com/*user/*editor/*
// @grant               none
// @downloadURL         https://update.greasyfork.org/scripts/3206/WME%20Color%20Highlights.user.js
// @updateURL           https://update.greasyfork.org/scripts/3206/WME%20Color%20Highlights.meta.js
// @version             3.20
// ==/UserScript==

const wmech_version = "3.20";

let wmeSDK;
const SEGMENTS_HIGHLIGHTING_LAYER = 'color_highlights_segments';
const PLACES_HIGHLIGHTING_LAYER = 'color_highlights_places';
const PERMANENT_HAZARDS_HIGHLIGHTING_LAYER = 'color_highlights_permanent_hazards';
window.SDK_INITIALIZED.then(() => {
    wmeSDK = getWmeSdk({scriptId: "wme-color-highlights", scriptName: "WME Color Highlights"});
    wmeSDK.Events.once({eventName: "wme-ready"}).then(initialiseHighlights);
});

const renderedHighlights = new Map();

function addHighlightLayer(layerName, style, dynamicProperties = [], additionalRules = []) {
    const styleContext = {};
    for (const property of dynamicProperties) {
        styleContext[property] = ({ feature }) => feature?.properties?.[property];
        style[property] = '${' + property + '}';
    }
    wmeSDK.Map.addLayer({
        layerName,
        styleContext,
        styleRules: [{ style: { pointerEvents: 'none', ...style } }, ...additionalRules],
    });
}

function initHighlightLayers() {
    const pointHighlightStyle = { pointRadius: 20, fillOpacity: 0.4, stroke: false };
    addHighlightLayer(SEGMENTS_HIGHLIGHTING_LAYER, { fill: false, strokeLinecap: 'butt' }, [
        'strokeColor', 'strokeOpacity', 'strokeWidth', 'strokeDashstyle',
    ]);
    addHighlightLayer(PLACES_HIGHLIGHTING_LAYER, {
        fillOpacity: 0.4,
        strokeLinecap: 'butt',
        strokeOpacity: 1,
    }, ['fillColor', 'strokeColor', 'strokeWidth', 'strokeDashstyle'], [{
        predicate: ({ geometryType }) => geometryType === 'Point',
        style: pointHighlightStyle,
    }]);
    addHighlightLayer(PERMANENT_HAZARDS_HIGHLIGHTING_LAYER, {
        ...pointHighlightStyle,
        fillColor: '#0f0',
    });
}

function makeHighlightFeature({ id, geometry }, properties = {}) {
    return { type: 'Feature', id, geometry, properties };
}

function updateHighlightLayer(layerName, features) {
    // Keep unchanged features on the layer between refreshes.
    const previous = renderedHighlights.get(layerName) ?? new Map();
    renderedHighlights.set(layerName, previous);
    const next = new Map();
    const additions = [];
    for (const feature of features) {
        const signature = JSON.stringify(feature);
        next.set(feature.id, signature);
        if (previous.get(feature.id) !== signature) {
            additions.push(feature);
        }
    }
    const removals = [...previous.keys()].filter(id => previous.get(id) !== next.get(id));
    if (removals.length) {
        wmeSDK.Map.removeFeaturesFromLayer({ layerName, featureIds: removals });
        removals.forEach(id => previous.delete(id));
    }
    if (additions.length) {
        wmeSDK.Map.addFeaturesToLayer({ layerName, features: additions });
        additions.forEach(({ id }) => previous.set(id, next.get(id)));
    }
}

function getSelectedIds(objectType) {
    const selection = wmeSDK.Editing.getSelection();
    return new Set(selection?.objectType === objectType ? selection.ids.map(String) : []);
}

function segmentIntersectsExtent(coordinates, [west, south, east, north]) {
    let minLon = Infinity;
    let maxLon = -Infinity;
    let minLat = Infinity;
    let maxLat = -Infinity;
    for (const [lon, lat] of coordinates) {
        minLon = Math.min(minLon, lon);
        maxLon = Math.max(maxLon, lon);
        minLat = Math.min(minLat, lat);
        maxLat = Math.max(maxLat, lat);
    }
    if (minLat > north || maxLat < south) return false;

    const right = east < west ? east + 360 : east;
    return [-360, 0, 360].some(offset => minLon + offset <= right && maxLon + offset >= west);
}

// global variables

const advancedMode = false;
const lastModified = false;
let venueMainCategories = [];

function highlightSegments() {

    const showLocked = getId('_cbHighlightLocked').checked;
    const showToll = getId('_cbHighlightToll').checked;
    const showNoCity = getId('_cbHighlightNoCity').checked;
    const showAltName = getId('_cbHighlightAltName').checked;
    const showNoName = getId('_cbHighlightUnnamed').checked;
    const showOneWay = getId('_cbHighlightOneWay').checked;
    const showRestrictions = getId('_cbHighlightRestrictions').checked;
    const showSpeedLimits = getId('_cbHighlightSpeedLimits').checked;
    const showAvgSpeedCams = getId('_cbHighlightAvgSpeedCams').checked;
    const showLanes = getId('_cbHighlightLanes').checked;
    const plusRamps = getId('_cbHighlightPlusRampLimits').checked;
    const plusStreets = getId('_cbHighlightPlusStreetLimits').checked;
    let specificCity = getId('_cbHighlightCity').checked;
    const specificCityInvert = getId('_cbHighlightCityInvert').checked;
    const specificRoadType = getId('_cbHighlightRoadType').checked;
    const showNoHNs = getId('_cbHighlightNoHN').checked;
    const showRoutingPref = getId('_cbHighlightRoutingPref').checked;

    const showRecent = getId('_cbHighlightRecent').checked;
    let specificEditor = getId('_cbHighlightEditor').checked;
    const specificEditorInvert = getId('_cbHighlightEditorInvert').checked;

    // master switch when all options are off
    if (!(showLocked || showToll || showNoCity || showNoName || showAltName || showOneWay || showRestrictions
          || specificCity || specificEditor || specificRoadType || showRecent || showSpeedLimits || showAvgSpeedCams
          || showLanes || showNoHNs || showRoutingPref)) {
        updateHighlightLayer(SEGMENTS_HIGHLIGHTING_LAYER, []);
        getId('_numUserHighlighted').textContent = '';
        getId('_numCityHighlighted').textContent = '';
        return;
    }

    const today = new Date();
    let recentDays;
    let selectedUserId = null;
    let selectedCityId = null;
    if (specificEditor) {
        const selectUser = getId('_selectUser');
        if (selectUser.selectedIndex >= 0)
            selectedUserId = selectUser.options[selectUser.selectedIndex].value;
        else
            specificEditor = false;
    }

    if (specificCity) {
        const selectCity = getId('_selectCity');
        if (selectCity.selectedIndex >= 0)
            selectedCityId = selectCity.options[selectCity.selectedIndex].value;
        else
            specificCity = false;
    }

    if (specificRoadType) {
        var selectedRoadType;
        const selectRoadType = getId('_selectRoadType');
        if (selectRoadType.selectedIndex >= 0)
            selectedRoadType = selectRoadType.options[selectRoadType.selectedIndex].value;
    }

    if (showRecent) {
        recentDays = Number(getId('_numRecentDays').value) || 0;
    }

    // counters
    let numUserHighlighted = 0;
    let numCityHighlighted = 0;
    const streetData = new Map(wmeSDK.DataModel.Streets.getAll().map(street => [street.id, street]));
    const cityData = new Map(wmeSDK.DataModel.Cities.getAll().map(city => [city.id, city]));
    const selectedIds = getSelectedIds('segment');
    const zoomLevel = wmeSDK.Map.getZoomLevel();
    const extent = wmeSDK.Map.getMapExtent();
    const roadsVisible = wmeSDK.LayerSwitcher.getWMELayerVisibility({ layerName: 'roads' });
    const pathsVisible = wmeSDK.LayerSwitcher.getWMELayerVisibility({ layerName: 'paths' });
    const features = [];
    const pathRoadTypes = [5, 10, 16];

    for (const segment of wmeSDK.DataModel.Segments.getAll()) {
        const roadType = segment.roadType;
        const isPath = pathRoadTypes.includes(roadType);
        if (!segment.geometry || selectedIds.has(String(segment.id)) ||
            (isPath ? !pathsVisible : !roadsVisible) ||
            (zoomLevel <= 15 && (roadType < 2 || roadType > 7)) ||
            !segmentIntersectsExtent(segment.geometry.coordinates, extent)) {
            continue;
        }

        // Newly paved roads and roads without nodes.
        if (segment.primaryStreetId === null ||
            (segment.toNodeId === null && segment.fromNodeId === null && roadType < 9)) {
            if (showNoName) {
                features.push(makeHighlightFeature(segment, {
                    strokeColor: '#f00', strokeOpacity: 0.75, strokeWidth: 10, strokeDashstyle: 'solid',
                }));
            }
            continue;
        }

        // get attributes for this segment
        const locked = segment.lockRank > 0;

        const street = streetData.get(segment.primaryStreetId);
        const noName = street?.isEmpty;
        const cityID = street?.cityId;
        const city = cityData.get(cityID);
        const noCity = !!city?.isEmpty;

        const oneWay = !segment.isTwoWay;
        const hasRestrictions = segment.hasRestrictions;
        const updatedBy = segment.modificationData.updatedBy;
        const isRoundabout = !!segment.junctionId;
        const hasHouseNumbers = segment.hasHouseNumbers;

        // default colours
        let newColor = "#dd7700";
        let newOpacity = 0;
        let newDashes = "solid";
        let newWidth = 6;

        // Recent Edits within X days, with decaying green opacity
        if (showRecent) {
            let editDays = (today.getTime() - segment.modificationData.createdOn) / 86400000;
            if (segment.modificationData.updatedOn !== null) {
                editDays = (today.getTime() - segment.modificationData.updatedOn) / 86400000;
            }
            if (recentDays >= 0 && editDays <= recentDays) {
                if ((updatedBy == selectedUserId) || (!specificEditor)) {
                    //var heatScale = 0.75 / recentDays;
                    //newColor = "#0f0";
                    const shade = Math.floor(editDays * 128 / (recentDays || 1));
                    newColor = "rgb(" + (0) + ", " + (255 - shade) + ", " + (0) + ")";
                    newOpacity = 0.5;
                    //newOpacity = Math.min(0.999999, 1 - (editDays * heatScale));
                }
            }
        }

        // Toll = Dashed
        else if (showToll && isTollSegment(segment.id)) {
            newColor = "#00f";
            newOpacity = 0.5;
            newDashes = "dash";
        }

        // No Edit = Black
        else if (showLocked && !canEdit(segment.id)) {
            newColor = "#000";
            newOpacity = 0.75;
            newWidth = 3;
        }

        // Locked = Red
        else if (locked && showLocked) {
            newColor = "#f00";
            newWidth = 6;
            newOpacity = 0.2 * Math.min(5, segment.lockRank);
        }

        else if (hasRestrictions && showRestrictions) {
            newColor = "#909";
            newDashes = "dash";
            newOpacity = 0.5;
        }

        // alternate names
        else if (showAltName && segment.alternateStreetIds.length > 0) {
            newColor = "#9C0";
            newOpacity = 0.75;
            if (noName) {
                newDashes = "dash";
            }
        }

        // No Speed Limits = Orange
        else if (showSpeedLimits && (plusStreets && segment.roadType == 1 || plusRamps && segment.roadType == 4 || segment.roadType > 1 && segment.roadType != 4)
            && segment.roadType < 8 && segment.roadType != 5
            && (plusStreets || segment.junctionId == null)
            && (
                ((segment.isAtoB || segment.isTwoWay) && (segment.fwdSpeedLimit == null || !segment.isFwdSpeedLimitVerified)) ||
                ((segment.isBtoA || segment.isTwoWay) && (segment.revSpeedLimit == null || !segment.isRevSpeedLimitVerified)))
            ) {
            newColor = "#f80";
            newOpacity = 0.8;
            newWidth = 4;
        }

        // Average Speed Cameras = Blue
        else if (showAvgSpeedCams && (segment.flagAttributes.fwdSpeedCamera || segment.flagAttributes.revSpeedCamera)) {
            newColor = "#00f";
            newOpacity = 0.4;
            newWidth = 4;
        }

        // Lane guidance = Cyan
        else if (showLanes && (segment.flagAttributes.fwdLanesEnabled || segment.flagAttributes.revLanesEnabled)) {
            newColor = "#088";
            newOpacity = 0.8;
            newWidth = 4;
            newDashes = "dot";
        }

        // Unnamed (No Name) = Orange
        // except roundabouts and non-Streets
        else if (noName && showNoName && !isRoundabout && segment.roadType < 8) {
            newColor = "#fb0";
            newOpacity = 0.6;
        }

        // No City = Gray
        else if (noCity && showNoCity) {
            newColor = "#888";
            newOpacity = 0.5;
        }

        // One Way = Blue
        else if (oneWay && showOneWay) {
            newColor = "#00f";
            newOpacity = 0.4;
            newWidth = 4;
        }
        // segment with special flags
        else if (specificRoadType && (selectedRoadType >= 64 && selectedRoadType < 98)) {
            // - any flags
            if (selectedRoadType == 64 && Object.values(segment.flagAttributes).some(value => value === true)) {
                newColor = "#909";
                newOpacity = 0.5;
                newWidth = 4;
            }
            // - tunnel
            else if (selectedRoadType == 65 && segment.flagAttributes.tunnel) {
                newColor = "#909";
                newOpacity = 0.5;
                newWidth = 4;
            }
            // - tunnel and elevation
            else if (selectedRoadType == 66 && segment.flagAttributes.tunnel && segment.elevationLevel != 0) {
                newColor = "teal";
                // Railway tunnels
                newOpacity = (segment.roadType == 18) ? 0.4 : 0.8;

                switch (segment.elevationLevel) {
                    case -1:
                        newColor = "green";
                        break;
                    case -2:
                        newColor = "blue";
                        break;
                    case -3:
                        newColor = "purple";
                        break;
                    case -4:
                        newColor = "red";
                        break;
                    case -5:
                        newColor = "darkblue";
                        break;
                    case -6:
                        newColor = "black";
                        break;
                    case -7:
                        newColor = "darkblue";
                        newDashes = "dash";
                        break;
                    case -8:
                        newColor = "black";
                        newDashes = "dash";
                }
            }
            // - unpaved
            else if (selectedRoadType == 67 && segment.flagAttributes.unpaved) {
                newColor = "#900";
                newOpacity = 0.5;
                newWidth = 4;
            }
            // - headlights required
            else if (selectedRoadType == 68 && segment.flagAttributes.headlights) {
                newColor = "#909";
                newOpacity = 0.5;
                newWidth = 4;
            }
            // - beacons
            else if (selectedRoadType == 69 && segment.flagAttributes.beacons) {
                newColor = "#909";
                newOpacity = 0.5;
                newWidth = 4;
            }
            // - nearbyHOV
            else if (selectedRoadType == 70 && segment.flagAttributes.nearbyHOV) {
                newColor = "#909";
                newOpacity = 0.5;
                newWidth = 4;
            }
        }

        // selected road type = purple
        else if (specificRoadType && segment.roadType == selectedRoadType) {
            newColor = "#909";
            newOpacity = 0.5;
            newWidth = 4;
        }

        // special road types: non-drivable / non-routable
        else if (specificRoadType && selectedRoadType == 98 && nonRoutableTypes.includes(segment.roadType)) {
            newColor = "#909";
            newOpacity = 0.5;
            newWidth = 4;
        }
        else if (specificRoadType && selectedRoadType == 99 && nonDrivableTypes.includes(segment.roadType)) {
            newColor = "#909";
            newOpacity = 0.5;
            newWidth = 4;
        }

        // highlight roads with a routing preferrence set
        else if (showRoutingPref && segment.routingRoadType != null) {
            switch (segment.routingRoadType) {
                case 1: // St
                    newColor = "#ffffeb";
                    break;
                case 2: // PS
                    newColor = "#f0ea58";
                    break;
                case 3: // FW
                    newColor = "#c577d2";
                    break;
                case 6: // MH
                    newColor = "#45b8d1";
                    break;
                case 7: // mH
                    newColor = "#69bf88";
            }
            newOpacity = 0.5;
            newWidth = 6;
        }

        // highlight roads with no house numbers (except Roundabouts, Freeways, Ramps and Walking Trails)
        else if (!hasHouseNumbers && showNoHNs && segment.junctionId == null && segment.roadType < 8 && (segment.roadType < 3 || segment.roadType > 5)) {
            newColor = "#800000";
            newOpacity = 0.5;
            newDashes = "dash";
        }

        // highlight segments by selected user, unless already highlighted
        if (specificEditor && !showRecent) {
            let editorMatch = (updatedBy == selectedUserId);
            if (specificEditorInvert) {
                editorMatch = !editorMatch;
            }

            if (editorMatch && newColor == "#dd7700") {
                newColor = "#00ff00";
                newOpacity = 0.5;
                numUserHighlighted++;
            }
            else if (!editorMatch) {
                newColor = "#dd7700";
                newOpacity = 0;
                newDashes = "solid";
            }
        }

        // highlight segments by selected City, unless already highlighted
        // if city is only on an alternate street highlight it with dashes
        if (specificCity) {
            let altCityMatch = false;
            let specificCityMatch = (cityID == selectedCityId);
            if (specificCityInvert)
                specificCityMatch = (cityID != selectedCityId && !noCity);
            if (!specificCityMatch) {
                // look for matching city in alternate streets
                for (let streetId of segment.alternateStreetIds) {
                    const currentStreet = streetData.get(streetId);
                    if (currentStreet == null)
                        continue;
                    let cityMatch = (currentStreet.cityId == selectedCityId);
                    if (specificCityInvert)
                        cityMatch = !cityMatch
                    if (cityMatch) {
                        altCityMatch = true;
                        break;
                    }
                }
            }

            if (specificCityMatch && (newColor == "#dd7700" || newColor == "#888")) {
                newColor = "#ed28ea";
                newOpacity = 0.5;
                newDashes = "solid";
                numCityHighlighted++;
            }
            else if (altCityMatch && (newColor == "#dd7700" || newColor == "#888")) {
                newColor = "#ed28eb";
                newOpacity = 0.5;
                newDashes = "dash";
                newWidth = 6;
                numCityHighlighted++;
            }
            else if (!specificCityMatch && !altCityMatch && !noCity) {
                newColor = "#dd7700";
                newOpacity = 0;
                newDashes = "solid";
            }
        }

        if (newOpacity > 0) {
            features.push(makeHighlightFeature(segment, {
                strokeColor: newColor,
                strokeOpacity: newOpacity,
                strokeDashstyle: newDashes,
                strokeWidth: newWidth,
            }));
        }
    }
    updateHighlightLayer(SEGMENTS_HIGHLIGHTING_LAYER, features);

    const numUserHighlightedText = getId('_numUserHighlighted');
    if (specificEditor)
        numUserHighlightedText.innerHTML = ' = ' + numUserHighlighted;
    else
        numUserHighlightedText.innerHTML = '';

    const numCityHighlightedText = getId('_numCityHighlighted');
    if (specificCity)
        numCityHighlightedText.innerHTML = ' = ' + numCityHighlighted;
    else
        numCityHighlightedText.innerHTML = '';
} // end of function

function isTollSegment(segmentId) {
    return wmeSDK.DataModel.Segments.isTollSegment({segmentId: segmentId});
}

function canEdit(segmentId) {
    return wmeSDK.DataModel.Segments.hasPermissions({segmentId: segmentId});
}

function highlightPlaces() {
    const showPlaces = getId('_cbHighlightPlaces').checked;
    getId('_cbHighlightLockedPlaces').disabled = !showPlaces;
    getId('_cbHighlightIncompletePlaces').disabled = !showPlaces;

    if (!showPlaces || !wmeSDK.LayerSwitcher.getWMELayerVisibility({ layerName: 'places' })) {
        updateHighlightLayer(PLACES_HIGHLIGHTING_LAYER, []);
        return;
    }

    const showLocked = getId('_cbHighlightLockedPlaces').checked;
    const showIncomplete = getId('_cbHighlightIncompletePlaces').checked;
    let specificCity = getId('_cbHighlightCity').checked;
    const specificCityInvert = getId('_cbHighlightCityInvert').checked;
    let showRecent = getId('_cbHighlightRecent').checked;

    if (specificCity) {
        const selectCity = getId('_selectCity');
        var selectedCityId;
        if (selectCity.selectedIndex >= 0) {
            selectedCityId = selectCity.options[selectCity.selectedIndex].value;
        }
        else {
            specificCity = false;
        }
    }

    let specificEditor = getId('_cbHighlightEditor').checked;
    const specificEditorInvert = getId('_cbHighlightEditorInvert').checked;

    if (specificEditor) {
        const selectEditor = getId('_selectUser');
        var selectedEditorId;
        if (selectEditor.selectedIndex >= 0) {
            selectedEditorId = selectEditor.options[selectEditor.selectedIndex].value;
        }
        else {
            specificEditor = false;
        }
    }

    if (showRecent) {
        var recentDays = getId('_numRecentDays').value;
        if (recentDays === undefined) recentDays = 0;
        if (recentDays == 0) showRecent = false;
    }

    const selectedIds = getSelectedIds('venue');
    const features = [];
    for (const venue of wmeSDK.DataModel.Venues.getAll()) {
        if (!venue.geometry || venue.approved === false || selectedIds.has(String(venue.id))) {
            continue;
        }

        const style = getPlaceHighlightStyle(venue, {
            showLocked, showIncomplete, specificCity, specificCityInvert, selectedCityId,
            specificEditor, specificEditorInvert, selectedEditorId, showRecent, recentDays,
        });
        if (style) {
            features.push(makeHighlightFeature(venue, style));
        }
    }
    updateHighlightLayer(PLACES_HIGHLIGHTING_LAYER, features);
}

function getPlaceHighlightStyle(venue, {
    showLocked, showIncomplete, specificCity, specificCityInvert, selectedCityId,
    specificEditor, specificEditorInvert, selectedEditorId, showRecent, recentDays,
}) {
    const { categories } = venue;
    const isPoint = venue.geometry.type === 'Point';
    const style = {
        geometryType: venue.geometry.type,
        fillColor: 'transparent',
        strokeColor: 'transparent',
        strokeDashstyle: 'solid',
        strokeWidth: 3,
    };
    function setColors(foreground, background) {
        style.fillColor = isPoint ? foreground : background;
        if (!isPoint) {
            style.strokeColor = foreground;
        }
        return style;
    }

    const address = showIncomplete || specificCity
        ? wmeSDK.DataModel.Venues.getAddress({ venueId: venue.id })
        : null;

    if (showIncomplete) {
        let incomplete = false;
        let colorhilite = false;

        // check for missing venue name (ignoring residentials)
        if (!venue.name) {
            incomplete = !venue.isResidential;
            colorhilite = true;
        }

        // check for missing street name
        if (!address.street?.name) {
            incomplete = true;
            colorhilite = true;
        }

        // check for missing house number
        else if (venue.isResidential && address.houseNumber == null) {
            incomplete = true;
            colorhilite = true;
        }

        // check for category group used as category
        else if (categories.length === 0
            || venueMainCategories.some(category => categories.includes(category))) {
            incomplete = (venue.lockRank == 0);
        }
        else if (venue.externalProviderIds?.length === 0) {
            incomplete = true;
        }

        const skipColoringCategories = [
            "JUNCTION_INTERCHANGE",
            "CANAL",
            "RIVER_STREAM",
            "SEA_LAKE_POOL",
            "PARK",
            "SWAMP_MARSH",
            "FOREST_GROVE",
            "GOLF_COURSE"
        ];

        if (incomplete && skipColoringCategories.some(category => categories.includes(category))) {
            incomplete = false;
            colorhilite = false;
        }

        if (incomplete) {
            if (isPoint) {
                style.fillColor = colorhilite ? 'orange' : 'white';
                return style;
            }
            if (colorhilite) {
                setColors("orange", "white");
            }
            else {
                style.strokeColor = '#ca9ace';
            }
            style.strokeDashstyle = 'dash';
            style.strokeWidth = 4;
            return style;
        }
    }

    // highlight places which have the City field set in the address = pink
    if (specificCity && address.city?.id != null) {
        let selectedCityMatch = (specificCity && address.city.id == selectedCityId);
        if (specificCityInvert) selectedCityMatch = !selectedCityMatch;

        if (selectedCityMatch) {
            return setColors("#ed28ea", "#f8f");
        }
    }

    // highlight places which have been edited by selected editor = green
    if (specificEditor) {
        let editorMatch = (selectedEditorId === venue.modificationData.updatedBy);
        if (specificEditorInvert) {
            editorMatch = !editorMatch;
        }

        if (editorMatch) {
            return setColors("#0f0", "#8f8");
        }
    }

    // highlight places that have been edited recently
    if (showRecent) {
        const editedOn = venue.modificationData.updatedOn ?? venue.modificationData.createdOn;
        const editDays = (Date.now() - editedOn) / 86400000;
        if (editedOn !== null && editDays <= recentDays) {
            const shade = Math.floor(editDays * 128 / recentDays);
            const colour = "rgb(" + (0) + ", " + (255 - shade) + ", " + (0) + ")";
            return setColors(colour, colour);
        }
    }

    // residential = cyan edges, like house numbers
    if (venue.isResidential) {
        setColors("#44afcf", "#4ac");
    }

    // gas station = orange
    else if (categories.indexOf("GAS_STATION") > -1) {
        setColors("#f90", "#f91");
    }

    // parking lot = cyan
    else if (categories.indexOf("PARKING_LOT") > -1) {
        const parkingLotType = wmeSDK.DataModel.Venues.getParkingLotType({venueId: venue.id});
        if (!parkingLotType) {
            setColors("#099", "#0cc");
            style.strokeDashstyle = 'dash';
        }
        else if (parkingLotType === "PUBLIC") {
            setColors("#090", "#0cc");
        }
        else if (parkingLotType === "RESTRICTED") {
            setColors("#aa0", "#0cc");
        }
        else if (parkingLotType === "PRIVATE") {
            setColors("#a50", "#0cc");
        }
    }

    // water = blue
    else if (categories.indexOf("RIVER_STREAM") > -1 ||
        categories.indexOf("CANAL") > -1 ||
        categories.indexOf("SEA_LAKE_POOL") > -1) {
        setColors("#06c", "#09f");
        style.strokeDashstyle = 'solid';
    }

    // park/grass/trees = green
    else if (!showRecent && !specificEditor && (
        categories.indexOf("PARK") > -1 ||
        categories.indexOf("SWAMP_MARSH") > -1 ||
        categories.indexOf("FOREST_GROVE") > -1 ||
        categories.indexOf("GOLF_COURSE") > -1)) {
        setColors("#0b0", "#4f4");
        style.strokeDashstyle = 'solid';
    }

    // locked point places have red fill and locked area places have a red border
    if (showLocked && venue.lockRank > 0) {
        style[isPoint ? 'fillColor' : 'strokeColor'] = 'red';
    }
    if (style.fillColor !== 'transparent' || style.strokeColor !== 'transparent') {
        return style;
    }
    return null;
}

function getAllPermanentHazards() {
    return wmeSDK.DataModel.PermanentHazards.getAll();
}

function highlightPermanentHazards() {
    const layerName = PERMANENT_HAZARDS_HIGHLIGHTING_LAYER;
    if (!getId('_cbHighlightPermanentHazards').checked ||
        !wmeSDK.LayerSwitcher.getWMELayerVisibility({ layerName: 'permanentHazards' })) {
        updateHighlightLayer(layerName, []);
        return;
    }

    const selectEditor = getId('_selectUser');
    const editor = getId('_cbHighlightEditor').checked && selectEditor.selectedIndex >= 0
        ? selectEditor.options[selectEditor.selectedIndex].value
        : null;
    const invertEditor = getId('_cbHighlightEditorInvert').checked;
    const recentDays = getId('_cbHighlightRecent').checked ? Number(getId('_numRecentDays').value) : null;
    const now = Date.now();
    const features = [];

    for (const hazard of getAllPermanentHazards()) {
        const { createdOn, updatedOn, updatedBy } = hazard.modificationData;
        const editedOn = updatedOn ?? createdOn;
        const editorMatch = (updatedBy === editor) !== invertEditor;
        const recentMatch = editedOn !== null && (now - editedOn) / 86400000 <= recentDays;

        if (hazard.geometry && (editor !== null || recentDays !== null) &&
            (editor === null || editorMatch) && (recentDays === null || recentMatch)) {
            features.push(makeHighlightFeature(hazard));
        }
    }
    updateHighlightLayer(layerName, features);
}

// used when clicking an option that affects both Segments and Places
function highlightSegmentsAndPlaces() {
    highlightSegments();
    highlightPlaces();
}

function createHighlightMultipleLayers(segments, places, permanentHazards) {
    return function() {
        if (segments) highlightSegments();
        if (places) highlightPlaces();
        if (permanentHazards) highlightPermanentHazards();
    }
}

// add logged in user to drop-down list
function initUserList() {
    const thisUser = wmeSDK.State.getUserInfo();
    if (thisUser === null) {
        return;
    }

    const selectUser = getId('_selectUser');
    const usrOption = document.createElement('option');
    const usrText = document.createTextNode(thisUser.userName);
    usrOption.setAttribute('value', thisUser.userName);
    usrOption.appendChild(usrText);
    selectUser.appendChild(usrOption);
    console.info("WME Highlights: Init User list: " + thisUser.userName);
}

// add current city in to drop-down list
function initCityList() {
    const thisCity = wmeSDK.DataModel.Cities.getTopCity();
    if (thisCity == null) {
        return;
    }
    const cityName = thisCity.name;

    const selectCity = getId('_selectCity');
    const cityOption = document.createElement('option');
    const cityText = document.createTextNode(cityName);
    cityOption.appendChild(cityText);
    cityOption.setAttribute('value', thisCity.id);
    selectCity.appendChild(cityOption);
    console.info("WME Highlights: Init City list: " + cityName);

    wmeSDK.Events.off({
        eventName: "wme-map-data-loaded",
        eventHandler: initCityList,
    });
}

// populate drop-down list of editors
function updateUserList() {
    let editedBy;
    const selectUser = getId('_selectUser');

    // preserve current selection
    let currentId = null;
    if (selectUser.selectedIndex >= 0)
        currentId = selectUser.options[selectUser.selectedIndex].value;

    // collect array of users who have edited segments
    // create list of editors, starting with logged in user
    const editorNames = [];
    const thisUser = wmeSDK.State.getUserInfo();
    editorNames.push(thisUser.userName);

    // collect array of users who have edited segments
    for (let segment of wmeSDK.DataModel.Segments.getAll()) {
        if (!segment) {
            continue;
        }
        editedBy = segment.modificationData.createdBy;
        if (segment.modificationData.updatedBy) {
            editedBy = segment.modificationData.updatedBy;
        }
        if (editorNames.indexOf(editedBy) == -1) {
            editorNames.push(editedBy);
        }
    }
    // collect array of users who have edited places
    for (const venue of wmeSDK.DataModel.Venues.getAll()) {
        editedBy = venue.modificationData.createdBy;
        if (venue.modificationData.updatedBy) {
            editedBy = venue.modificationData.updatedBy;
        }
        if (editorNames.indexOf(editedBy) == -1) {
            editorNames.push(editedBy);
        }
    }
    // collect array of users who have edited permanent hazards
    for (const hazard of getAllPermanentHazards()) {
        editedBy = hazard.modificationData.createdBy;
        if (hazard.modificationData.updatedBy) {
            editedBy = hazard.modificationData.updatedBy;
        }
        if (editorNames.indexOf(editedBy) == -1) {
            editorNames.push(editedBy);
        }
    }
    if (editorNames.length === 0) {
        return;
    }

    editorNames.filter(x => x).sort(function (a, b) {
        return a.localeCompare(b);
    });

    // reset list
    selectUser.options.length = 0;

    // add all users in field of view
    for (const id of editorNames) {
        if (!id) {
            continue;
        }

        var usrOption = document.createElement('option');
        var usrText = document.createTextNode(id);
        if (currentId !== null && id == currentId) {
            usrOption.setAttribute('selected', true);
        }
        usrOption.setAttribute('value', id);
        usrOption.appendChild(usrText);
        selectUser.appendChild(usrOption);
    }
}

// populate drop-down list of Cities
function updateCityList() {
    const selectCity = getId('_selectCity');
    const cities = wmeSDK.DataModel.Cities.getAll();

    if (cities.isEmpty) {
        return;
    }

    // preserve current selection
    let currentId = null;
    if (selectCity.selectedIndex >= 0) {
        currentId = selectCity.options[selectCity.selectedIndex].value;
    }

    //=========================================================================================
    // This new block of code checks the following assumed conditions:
    // * Every U.S. city should have an associated state
    // * Every 'No city' U.S. city should be properly numbered (not an orphan blank city)
    // * We only care about states if get.cities shows us close enough to the U.S. to matter
    // * Any non US's city state code should be 99 (None/other)
    //========================================================================================

    // reset list
    selectCity.options.length = 0;

    const states = wmeSDK.DataModel.States.getAll();
    const numStates = states.filter(state => state.id != 1 && state.name != "").length;

    const countries = wmeSDK.DataModel.Countries.getAll()
    const numCountries = countries.length;

    // add all cities in field of view
    cities.sort(function (a, b) {
        return a.name.localeCompare(b.name)
    });
    for (const city of cities) {
        const cityID = city.id;
        // "State-like CityIDs" to ignore. These are consistently over 100,000,000.
        if (cityID > 100000000) {
            continue;
        }
        let cityName = city.name;
        const stateID = city.stateId;
        const countryID = city.countryId;

        if (countryID == 235) {  // for U.S. only
            // 'No City' segments in the U.S. should have an assigned state.
            // This ID has a prescribed range. If not in this range, we get 'other' state pollution in map,
            // or a bogus blank city associated to the state.

            if (city.isEmpty) {
                if (cityID >= 999900 && cityID <= 999999) {
                    cityName = "No City";
                }
                else {
                    cityName = "EMPTY CITY";
                }
            }
        }

        else { // for non U.S. segments
            if (city.isEmpty) {
                cityName = "No City";
            }
        }

        // State handling. All cities should have an associated state. Throw an error if not.
        if (numStates > 0) {
            const state = states.find(({id}) => id == stateID);
            // If more than one state, we're appending it. No brainer.
            if (numStates > 1) {
                // ... and, if one of those states is 'Other', that's an error. Report it.
                if (state.id === 99) {
                    cityName += ", " + "NO STATE";
                }
                // If we get here, the state ID should be fine. Append it.
                else {
                    cityName += ", " + state.name;
                }
            }

            // If we have more than one country and are in the US, append the state for sanity.
            if (numStates == 1 && numCountries > 1) {
                cityName += ", " + state.name;
            }
        }

            // If we're on a non-US street, state should always be 99, 'Other/none'.
        // Append if this is the case. Otherwise don't add anything.
        else if (stateID != 99 && stateID > 1) {
            cityName += ", INVALID STATE";
        }

        if (numCountries > 1) {
            const country = countries.find(({id}) => id == countryID);
            cityName += ", " + country.name.replace('United States', 'U.S.');
        }

        // create option in select menu
        const cityOption = document.createElement('option');
        const cityText = document.createTextNode(cityName);

        if (currentId !== null && cityID == currentId) {
            cityOption.setAttribute('selected', true);
        }

        cityOption.setAttribute('value', cityID);
        cityOption.appendChild(cityText);
        selectCity.appendChild(cityOption);
    }
}

const RoadTypes = {
    1: I18n.translations[I18n.locale].segment.road_types[1],                     // Street
    22: "- " + I18n.translations[I18n.locale].segment.road_types[22],                    // Narrow Street
    98: I18n.translations[I18n.locale].segment.categories.other_drivable,    // --------------
    108: "- " + I18n.translations[I18n.locale].segment.road_types[8],              // Off-Road / Not Maintained
    120: "- " + I18n.translations[I18n.locale].segment.road_types[20],             // Parking Lot Road
    117: "- " + I18n.translations[I18n.locale].segment.road_types[17],             // Private Road
    115: "- " + I18n.translations[I18n.locale].segment.road_types[15],             // Ferry
    199: I18n.translations[I18n.locale].segment.categories.non_drivable,    // --------------
    210: "- " + I18n.translations[I18n.locale].segment.road_types[10],             // Pedestrian Bw
    205: "- " + I18n.translations[I18n.locale].segment.road_types[5],              // Walking Trails
    216: "- " + I18n.translations[I18n.locale].segment.road_types[16],             // Stairway
    219: "- " + I18n.translations[I18n.locale].segment.road_types[19],             // Runway/Taxiway
//  2: "Primary Street",
//  3: "Freeways",
//  4: "Ramps",
//  6: "Major Highway",
//  7: "Minor Highway",
// 18: "Railroad",
// 14: "Ferry',
    364: "Special Flags",    // --------------
    365: "- " + I18n.translations[I18n.locale].edit.segment.fields.tunnel,
    366: "- " + I18n.translations[I18n.locale].edit.segment.fields.tunnel
        + " / " + I18n.translations[I18n.locale].edit.segment.fields.level,
    367: "- " + I18n.translations[I18n.locale].edit.segment.fields.unpaved,
    368: "- " + I18n.translations[I18n.locale].edit.segment.fields.headlights,
    369: "- " + I18n.translations[I18n.locale].edit.segment.fields.beacons,
    370: "- " + I18n.translations[I18n.locale].edit.segment.fields.nearbyHOV
};

const majorRoadTypes = [2, 3, 4, 6, 7];
var nonRoutableTypes = [8, 20, 17];
var nonDrivableTypes = [5, 10, 16, 18, 19, 14];

function populateRoadTypes() {
    const selectRoadType = getId('_selectRoadType');

    for (let id in RoadTypes) {
        const type = RoadTypes[id];
        const usrOption = document.createElement('option');
        const usrText = document.createTextNode(type);
        if (id == 1) {
            usrOption.setAttribute('selected', true);
        }
        usrOption.setAttribute('value', id % 100);
        usrOption.appendChild(usrText);
        selectRoadType.appendChild(usrOption);
    }
}

function getId(node) {
    return document.getElementById(node);
}

function initVenueMainCategories() {
    venueMainCategories = wmeSDK.DataModel.Venues.getVenueMainCategories()
        .map(venue => venue.id)
        .filter(venueId => venueId !== 'PARKING_LOT' && venueId !== 'CRISIS_LOCATIONS');
}

/* =========================================================================== */
async function initialiseHighlights() {
    console.group("WME Color Highlights: " + wmech_version);

    initHighlightLayers();

    const scriptTab = await wmeSDK.Sidebar.registerScriptTab();

    const section = document.createElement('section');
    section.id = "highlight-addon";

    const highlightOptionsSection = document.createElement('p');
    highlightOptionsSection.id = "highlightOptions";
    highlightOptionsSection.className = 'checkbox';
    highlightOptionsSection.innerHTML = `
            <b>Highlight Segments</b><br>
            <label title="Dotted = Automatic Locks (if available)"><input type="checkbox" id="_cbHighlightLocked" title="Locked Segments" /> Locks* (Red)</label><br>
            <label><input type="checkbox" id="_cbHighlightToll" /> Toll (Dashed)</label><br>
            <label title="Dotted = No Name"><input type="checkbox" id="_cbHighlightAltName" /> Alternate Name* (Lime)</label><br>
            <label title="Segments with unverified speed limits (Orange)"><input type="checkbox" id="_cbHighlightSpeedLimits" /> No Speed Limit</label>
            &nbsp; <label><input type="checkbox" id="_cbHighlightPlusRampLimits" />+Ramps</label>
            &nbsp; <label><input type="checkbox" id="_cbHighlightPlusStreetLimits" />+Streets</label><br>
            <label title="Average Speed Camera Zone"><input type="checkbox" id="_cbHighlightAvgSpeedCams" /> Avg Speed Cams (Blue)</label><br>
            <label><input type="checkbox" id="_cbHighlightUnnamed" /> No Name (Orange)</label><br>
            <label><input type="checkbox" id="_cbHighlightNoCity" /> No City (Gray)</label><br>
            <label><input type="checkbox" id="_cbHighlightOneWay" /> One Way (Blue)</label><br>
            <label><input type="checkbox" id="_cbHighlightRestrictions" /> Time/Vehicle Restrictions (Purple)</label><br>
            <label title="excluding Freeways and Ramps"><input type="checkbox" id="_cbHighlightNoHN" /> No House Numbers* (Dashed Maroon)</label><br>
            <label><input type="checkbox" id="_cbHighlightCity" /> Filter by City (Pink)</label> &nbsp;
            <label><input type="checkbox" id="_cbHighlightCityInvert" /> invert</label><br>
            <select id="_selectCity" name="_selectCity" style="margin: 0 0 4px 20px"></select>
            <span id="_numCityHighlighted"></span><br>
            <label><input type="checkbox" id="_cbHighlightRoadType" /> Highlight a Road Type (Purple)</label><br>
            <select id="_selectRoadType" name="_selectRoadType" style="margin: 0 0 4px 20px"></select><br>
        `;
    section.appendChild(highlightOptionsSection);

    const advancedOptionsSection = document.createElement('p');
    advancedOptionsSection.id = 'advancedOptions';
    advancedOptionsSection.className = 'checkbox';
    advancedOptionsSection.innerHTML = `
            <b>Advanced Options</b><br>
            <label><input type="checkbox" id="_cbHighlightRecent" /> Recently Edited (Green)</label><br>
            <input type="number" min="0" max="365" size="3" id="_numRecentDays" style="margin: 0 0 4px 20px" /> days<br>
            <label><input type="checkbox" id="_cbHighlightEditor" /> Filter by Editor (Green)</label> &nbsp;
            <label><input type="checkbox" id="_cbHighlightEditorInvert" /> invert</label><br>
            <select id="_selectUser" name="_selectUser" style="margin: 0 0 4px 20px"></select>
            <span id="_numUserHighlighted"></span><br>
            <label><input type="checkbox" id="_cbHighlightRoutingPref" /> Routing Preference (Mixed)</label><br>
            <label title="Lane Guidance"><input type="checkbox" id="_cbHighlightLanes" /> Lane Guidance (Cyan)</label><br>
        `;
    section.appendChild(advancedOptionsSection);

    const highlightPlacesSection = document.createElement('p');
    highlightPlacesSection.id = "highlightPlaces";
    highlightPlacesSection.className = 'checkbox';
    highlightPlacesSection.innerHTML = `
            <label title="parks/trees = green, water = blue, parking lot = cyan, everything else = pink">
                <input type="checkbox" id="_cbHighlightPlaces" /><b>Highlight Places</b>*
            </label><br />
            <label><input type="checkbox" id="_cbHighlightLockedPlaces" /> Locked Places* (Red)</label><br>
            <label title="If blank name or street, or wrong category"><input type="checkbox" id="_cbHighlightIncompletePlaces" /> Incomplete Places (Dashed Orange)</label><br>
        `;
    section.appendChild(highlightPlacesSection);

    const highlightHazardsSection = document.createElement('p');
    highlightHazardsSection.id = "highlightPermanentHazards";
    highlightHazardsSection.className = 'checkbox';
    highlightHazardsSection.innerHTML = `
            <label title="Highlight Permanent Hazards edited recently or by selected editor">
                <input type="checkbox" id="_cbHighlightPermanentHazards" />
                <b>Highlight Permanent Hazards</b>
            </label><br>
            <i style="padding-left: 20px">Show recent edits or last editor</i>
        `;
    section.appendChild(highlightHazardsSection);

    // Add footer link
    section.innerHTML += `
            <b><a href="https://greasyfork.org/scripts/3206-wme-color-highlights" target="_blank"><u>WME Color Highlights</u></a></b> &nbsp; v${wmech_version}
        `;

    scriptTab.tabLabel.innerText = 'Highlight';
    scriptTab.tabPane.innerHTML = section.innerHTML;

    // initialise drop-downs
    //initUserList();
    //initCityList();
    populateRoadTypes();

    initVenueMainCategories();

    // setup onclick handlers for instant update:
    getId('_cbHighlightLocked').onclick = highlightSegments;
    getId('_cbHighlightToll').onclick = highlightSegments;
    getId('_cbHighlightAltName').onclick = highlightSegments;
    getId('_cbHighlightUnnamed').onclick = highlightSegments;
    getId('_cbHighlightNoCity').onclick = highlightSegments;
    getId('_cbHighlightOneWay').onclick = highlightSegments;
    getId('_cbHighlightRestrictions').onclick = highlightSegments;
    getId('_cbHighlightSpeedLimits').onclick = highlightSegments;
    getId('_cbHighlightPlusRampLimits').onclick = highlightSegments;
    getId('_cbHighlightPlusStreetLimits').onclick = highlightSegments;
    getId('_cbHighlightAvgSpeedCams').onclick = highlightSegments;
    getId('_cbHighlightLanes').onclick = highlightSegments;
    getId('_cbHighlightRoutingPref').onclick = highlightSegments;
    getId('_cbHighlightNoHN').onclick = highlightSegments;

    getId('_cbHighlightRecent').onclick = createHighlightMultipleLayers(true, true, true);
    getId('_cbHighlightEditor').onclick = createHighlightMultipleLayers(true, true, true);
    getId('_cbHighlightEditorInvert').onclick = createHighlightMultipleLayers(true, true, true);
    getId('_cbHighlightCity').onclick = highlightSegmentsAndPlaces;
    getId('_cbHighlightCityInvert').onclick = highlightSegmentsAndPlaces;
    getId('_cbHighlightRoadType').onclick = highlightSegments;

    getId('_selectUser').onfocus = updateUserList;
    getId('_selectUser').onclick = function (e) {
        getId('_cbHighlightEditor').checked = 1;
        createHighlightMultipleLayers(true, true, true)(e);
    };

    getId('_selectCity').onfocus = updateCityList;
    getId('_selectCity').onclick = function () {
        getId('_cbHighlightCity').checked = 1;
        highlightSegmentsAndPlaces();
    };

    getId('_selectRoadType').onclick = function () {
        getId('_cbHighlightRoadType').checked = 1;
        highlightSegments();
    };

    getId('_numRecentDays').onchange = createHighlightMultipleLayers(true, true, true);
    getId('_numRecentDays').onclick = function (e) {
        getId('_cbHighlightRecent').checked = 1;
        createHighlightMultipleLayers(true, true, true)(e);
    };

    getId('_cbHighlightPlaces').onclick = highlightPlaces;
    getId('_cbHighlightLockedPlaces').onclick = highlightPlaces;
    getId('_cbHighlightIncompletePlaces').onclick = highlightPlaces;

    getId('_cbHighlightPermanentHazards').onclick = highlightPermanentHazards;


    // restore saved settings
    if (localStorage.WMEHighlightScript) {
        //console.debug("WME Highlights: loading options");
        const options = JSON.parse(localStorage.WMEHighlightScript);

        getId('_cbHighlightLocked').checked = (options[1] % 2 == 1);
        getId('_cbHighlightToll').checked = options[2];
        getId('_cbHighlightUnnamed').checked = options[3];
        getId('_cbHighlightNoCity').checked = options[4];
        getId('_cbHighlightOneWay').checked = options[5];
        getId('_cbHighlightCity').checked = options[15];
        getId('_cbHighlightRoadType').checked = options[16];
        getId('_selectRoadType').selectedIndex = options[17];
        getId('_cbHighlightPlaces').checked = options[7];
        getId('_cbHighlightRestrictions').checked = options[19];
        getId('_cbHighlightLockedPlaces').checked = options[20]; //(options[1] > 1);
        getId('_cbHighlightIncompletePlaces').checked = options[21];
        getId('_cbHighlightAltName').checked = options[22];
        getId('_cbHighlightSpeedLimits').checked = options[23];
        getId('_cbHighlightPlusRampLimits').checked = options[26];
        getId('_cbHighlightPlusStreetLimits').checked = options[24];
        getId('_cbHighlightAvgSpeedCams').checked = options[27];
        getId('_cbHighlightNoHN').checked = options[28];
        getId('_cbHighlightLanes').checked = options[29];

        if (options[12] === undefined) {
            options[12] = 7;
        }
        getId('_cbHighlightRecent').checked = options[11];
        getId('_numRecentDays').value = options[12];
        getId('_cbHighlightEditor').checked = options[13];
        getId('_cbHighlightRoutingPref').checked = options[25];

        getId('_cbHighlightPermanentHazards').checked = options[30] ?? false;
        getId('_cbHighlightEditorInvert').checked = options[31] ?? false;
    }
    else {
        getId('_cbHighlightPlaces').checked = true;
    }

    if (!getId('_cbHighlightPlaces').checked) {
        getId('_cbHighlightLockedPlaces').disabled = true;
        getId('_cbHighlightIncompletePlaces').disabled = true;
    }

    // overload the WME exit function
    const saveHighlightOptions = function () {
        if (localStorage) {
            //console.debug("WME Highlights: saving options");
            let options = [];

            // preserve previous options which may get lost after logout
            if (localStorage.WMEHighlightScript)
                options = JSON.parse(localStorage.WMEHighlightScript);

            options[1] = 1 * getId('_cbHighlightLocked').checked + 2 * getId('_cbHighlightLockedPlaces').checked;
            options[2] = getId('_cbHighlightToll').checked;
            options[3] = getId('_cbHighlightUnnamed').checked;
            options[4] = getId('_cbHighlightNoCity').checked;
            options[5] = getId('_cbHighlightOneWay').checked;
            options[7] = getId('_cbHighlightPlaces').checked;
            options[15] = getId('_cbHighlightCity').checked;
            options[16] = getId('_cbHighlightRoadType').checked;
            options[17] = getId('_selectRoadType').selectedIndex;
            options[19] = getId('_cbHighlightRestrictions').checked;
            options[20] = getId('_cbHighlightLockedPlaces').checked;
            options[21] = getId('_cbHighlightIncompletePlaces').checked;
            options[22] = getId('_cbHighlightAltName').checked;
            options[23] = getId('_cbHighlightSpeedLimits').checked;
            options[24] = getId('_cbHighlightPlusStreetLimits').checked;
            options[26] = getId('_cbHighlightPlusRampLimits').checked;
            options[27] = getId('_cbHighlightAvgSpeedCams').checked;
            options[28] = getId('_cbHighlightNoHN').checked;
            options[29] = getId('_cbHighlightLanes').checked;

            // advanced
            options[11] = getId('_cbHighlightRecent').checked;
            options[12] = getId('_numRecentDays').value;
            options[13] = getId('_cbHighlightEditor').checked;
            options[25] = getId('_cbHighlightRoutingPref').checked;

            // permanent hazards
            options[30] = getId('_cbHighlightPermanentHazards').checked;

            // editor invert
            options[31] = getId('_cbHighlightEditorInvert').checked;

            localStorage.WMEHighlightScript = JSON.stringify(options);
        }
    };
    window.addEventListener("beforeunload", saveHighlightOptions, false);

    for (const eventName of [
        'wme-map-data-loaded', 'wme-map-move-end', 'wme-map-zoom-changed',
        'wme-after-edit', 'wme-after-undo', 'wme-save-finished', 'wme-selection-changed',
    ]) {
        wmeSDK.Events.on({ eventName, eventHandler: refreshHighlights });
    }

    wmeSDK.Events.on({
        eventName: 'wme-map-layer-changed',
        eventHandler: ({ layerName }) => {
            if (!layerName.startsWith('color_highlights_')) refreshHighlights();
        },
    });

    wmeSDK.Events.on({
        eventName: "wme-map-data-loaded",
        eventHandler: initCityList,
    });
    refreshHighlights();
    console.groupEnd();
}

const refreshHighlights = debounce(function () {
    highlightSegments();
    highlightPlaces();
    highlightPermanentHazards();
}, 100);

function debounce(func, wait) {
    let timeout;
    return function (...args) {
        clearTimeout(timeout);
        timeout = setTimeout(() => func(...args), wait);
    };
}
