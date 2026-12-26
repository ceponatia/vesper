// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { placeFor } from "@vesper/economic-sandbox";
import { afterEach, expect, it, vi } from "vitest";
import { TradeMap } from "./trade-map";

afterEach(cleanup);

const rouen = placeFor("rouen");
const vancouver = placeFor("vancouver");
const osaka = placeFor("osaka");
const places = [rouen, vancouver, osaka].map((place) => ({ ...place, label: place.city, disrupted: false }));

it("zooms and pans, labels only the selected market, and recenters on reselection", () => {
  const props = { places, flows: [], selected: osaka.id, onSelect: vi.fn() };
  const { rerender } = render(<TradeMap {...props} showLabel={false} selectionKey={0} />);
  const map = screen.getByRole("region", { name: "Trade map" });
  const drawing = within(map).getByRole("img");
  const world = drawing.getAttribute("viewBox");
  expect(within(map).queryByText(osaka.city)).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  expect(drawing.getAttribute("viewBox")).not.toBe(world);

  rerender(<TradeMap {...props} showLabel={false} selectionKey={1} />);
  expect(drawing.getAttribute("viewBox")).toBe(world);

  rerender(<TradeMap {...props} showLabel selectionKey={2} />);
  const selectedView = drawing.getAttribute("viewBox");
  expect(within(map).getByText(osaka.city)).toBeTruthy();
  expect(within(map).queryByText(rouen.city)).toBeNull();
  fireEvent.keyDown(map, { key: "ArrowLeft" });
  expect(drawing.getAttribute("viewBox")).not.toBe(selectedView);

  rerender(<TradeMap {...props} showLabel selectionKey={3} />);
  expect(drawing.getAttribute("viewBox")).toBe(selectedView);
  fireEvent.click(screen.getByRole("button", { name: "World view" }));
  expect(drawing.getAttribute("viewBox")).toBe(world);
  expect(within(map).getByText(osaka.city)).toBeTruthy();
});

it("lets a user choose either market when two pins occupy one tap area", () => {
  const nearby = places.slice(0, 2).map((place) => ({ ...place, lat: rouen.lat, lon: rouen.lon }));
  const onSelect = vi.fn();
  render(<TradeMap places={nearby} flows={[]} selected={rouen.id} showLabel={false} selectionKey={0} onSelect={onSelect} />);

  fireEvent.click(screen.getByRole("button", { name: /2 markets near Rouen/ }));
  const chooser = screen.getByRole("dialog", { name: "Nearby markets" });
  fireEvent.click(within(chooser).getByRole("button", { name: /Vancouver/ }));
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(vancouver.id);
  expect(screen.queryByRole("dialog")).toBeNull();
});
