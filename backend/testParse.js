import * as cheerio from 'cheerio';
const xml = `<?xml version="1.0" encoding="UTF-8"?><ns5:MessageCollection xmlns:ns5="http://www.faa.aero/nas/3.0" xmlns:ns2="http://www.fixm.aero/base/3.0" xmlns:ns3="http://www.fixm.aero/flight/3.0" xmlns:ns4="http://www.fixm.aero/foundation/3.0"><message xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="ns5:FlightMessageType"><flight xsi:type="ns5:NasFlightType" centre="ZAB" source="OH" system="SLC" timestamp="2026-04-13T23:48:07.060Z"><enRoute xsi:type="ns5:NasEnRouteType"><boundaryCrossings xsi:type="ns5:NasUnitBoundaryType"><handoff xsi:type="ns5:NasHandoffType" event="RETRACTION"><receivingUnit xsi:type="ns2:IdentifiedUnitReferenceType" unitIdentifier="ZLA" sectorIdentifier="39"/><transferringUnit xsi:type="ns2:IdentifiedUnitReferenceType" unitIdentifier="ZAB" sectorIdentifier="65"/><acceptingUnit xsi:type="ns2:IdentifiedUnitReferenceType" unitIdentifier="ZAB" sectorIdentifier="65"/></handoff></boundaryCrossings></enRoute><flightIdentification xsi:type="ns5:NasFlightIdentificationType" computerId="582" siteSpecificPlanId="163" aircraftIdentification="DAL2568"/></flight></message></ns5:MessageCollection>`;

const $ = cheerio.load(xml, { xmlMode: true });

const callsignNode = $('flightIdentification').attr('aircraftIdentification');
let sector = null;

const acceptingUnit = $('acceptingUnit').first();
const receivingUnit = $('receivingUnit').first();
const transferringUnit = $('transferringUnit').first();

console.log("Callsign:", callsignNode);
console.log("Accepting:", acceptingUnit.length ? acceptingUnit.attr('unitIdentifier') + ' ' + acceptingUnit.attr('sectorIdentifier') : 'None');
console.log("Receiving:", receivingUnit.length ? receivingUnit.attr('unitIdentifier') + ' ' + receivingUnit.attr('sectorIdentifier') : 'None');
console.log("Transferring:", transferringUnit.length ? transferringUnit.attr('unitIdentifier') + ' ' + transferringUnit.attr('sectorIdentifier') : 'None');
