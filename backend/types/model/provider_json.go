package model

import (
	"bytes"
	"encoding/json"
	"reflect"
	"sort"
	"strconv"
	"strings"
)

var legacyProviderNames = strings.NewReplacer(
	"ai_provider", "agent",
	"aiProvider", "agent",
	"AIProvider", "Agent",
)

// UnmarshalProviderJSON reads older Quartet records using the current field
// names. Only fields in the destination schema are converted. Map keys and
// opaque JSON, such as workflow variables and tool arguments, belong to users.
func UnmarshalProviderJSON(data []byte, dst any) error {
	if bytes.Contains(data, []byte("agent")) || bytes.Contains(data, []byte("Agent")) {
		var err error
		data, err = rewriteProviderJSON(data, reflect.TypeOf(dst), false)
		if err != nil {
			return err
		}
	}
	return json.Unmarshal(data, dst)
}

// MarshalProviderFingerprint preserves the JSON bytes used by existing
// idempotency receipts and timer approvals across the vocabulary change.
func MarshalProviderFingerprint(value any) ([]byte, error) {
	data, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	return rewriteProviderJSON(data, reflect.TypeOf(value), true)
}

type providerJSONField struct {
	name string
	typ  reflect.Type
}

type providerJSONEdit struct {
	start int
	end   int
	value string
}

type providerJSONRewriter struct {
	data         []byte
	decoder      *json.Decoder
	legacyOutput bool
	fields       map[reflect.Type]map[string]providerJSONField
	edits        []providerJSONEdit
}

func rewriteProviderJSON(data []byte, typ reflect.Type, legacyOutput bool) ([]byte, error) {
	r := providerJSONRewriter{
		data: data, decoder: json.NewDecoder(bytes.NewReader(data)), legacyOutput: legacyOutput,
		fields: make(map[reflect.Type]map[string]providerJSONField),
	}
	if err := r.value(typ); err != nil {
		return nil, err
	}
	if len(r.edits) == 0 {
		return data, nil
	}
	sort.Slice(r.edits, func(i, j int) bool { return r.edits[i].start < r.edits[j].start })
	result := make([]byte, 0, len(data))
	pos := 0
	for _, edit := range r.edits {
		result = append(result, data[pos:edit.start]...)
		result = append(result, strconv.Quote(edit.value)...)
		pos = edit.end
	}
	return append(result, data[pos:]...), nil
}

func indirectJSONType(typ reflect.Type) reflect.Type {
	for typ != nil && typ.Kind() == reflect.Pointer {
		typ = typ.Elem()
	}
	return typ
}

func (r *providerJSONRewriter) value(typ reflect.Type) error {
	typ = indirectJSONType(typ)
	if typ == reflect.TypeFor[GraphWorkflowType]() || typ == reflect.TypeFor[GraphEventType]() {
		return r.enum(typ)
	}
	if typ == nil || (typ.Kind() != reflect.Struct && typ.Kind() != reflect.Map &&
		typ.Kind() != reflect.Slice && typ.Kind() != reflect.Array) {
		var raw json.RawMessage
		return r.decoder.Decode(&raw)
	}
	start, err := r.decoder.Token()
	if err != nil {
		return err
	}
	switch start {
	case json.Delim('{'):
		return r.object(typ)
	case json.Delim('['):
		var itemType reflect.Type
		if typ.Kind() == reflect.Slice || typ.Kind() == reflect.Array {
			itemType = typ.Elem()
		}
		for r.decoder.More() {
			if err := r.value(itemType); err != nil {
				return err
			}
		}
		_, err = r.decoder.Token()
	}
	return err
}

func (r *providerJSONRewriter) object(typ reflect.Type) error {
	var fieldTypes map[string]providerJSONField
	var itemType reflect.Type
	switch typ.Kind() {
	case reflect.Struct:
		fieldTypes = r.structFields(typ)
	case reflect.Map:
		itemType = typ.Elem()
	}
	var aliases []providerJSONEdit
	var current map[string]bool
	for r.decoder.More() {
		offset := int(r.decoder.InputOffset())
		token, err := r.decoder.Token()
		if err != nil {
			return err
		}
		key, _ := token.(string)
		field, ok := fieldTypes[key]
		if !ok {
			if err := r.value(itemType); err != nil {
				return err
			}
			continue
		}
		if r.legacyOutput {
			if legacy := legacyProviderNames.Replace(key); legacy != key {
				r.edits = append(r.edits, r.edit(offset, legacy))
			}
		} else if key != field.name {
			aliases = append(aliases, r.edit(offset, field.name))
		} else if legacyProviderNames.Replace(key) != key {
			if current == nil {
				current = make(map[string]bool)
			}
			current[key] = true
		}
		if err := r.value(field.typ); err != nil {
			return err
		}
	}
	for _, alias := range aliases {
		if !current[alias.value] {
			r.edits = append(r.edits, alias)
		}
	}
	_, err := r.decoder.Token()
	return err
}

func (r *providerJSONRewriter) structFields(typ reflect.Type) map[string]providerJSONField {
	if fields, ok := r.fields[typ]; ok {
		return fields
	}
	fields := make(map[string]providerJSONField)
	r.fields[typ] = fields
	for _, field := range reflect.VisibleFields(typ) {
		if !field.IsExported() {
			continue
		}
		name, _, _ := strings.Cut(field.Tag.Get("json"), ",")
		if name == "-" {
			continue
		}
		if name == "" {
			if field.Anonymous && indirectJSONType(field.Type).Kind() == reflect.Struct {
				continue
			}
			name = field.Name
		}
		entry := providerJSONField{name: name, typ: field.Type}
		fields[name] = entry
		if !r.legacyOutput {
			fields[legacyProviderNames.Replace(name)] = entry
		}
	}
	return fields
}

func (r *providerJSONRewriter) edit(offset int, value string) providerJSONEdit {
	end := int(r.decoder.InputOffset())
	return providerJSONEdit{start: offset + bytes.IndexByte(r.data[offset:end], '"'), end: end, value: value}
}

func (r *providerJSONRewriter) enum(typ reflect.Type) error {
	offset := int(r.decoder.InputOffset())
	var value string
	if err := r.decoder.Decode(&value); err != nil {
		return err
	}
	switch typ {
	case reflect.TypeFor[GraphWorkflowType]():
		if r.legacyOutput && value == string(GraphWorkflowTypeCLI) {
			r.edits = append(r.edits, r.edit(offset, "agent"))
		}
		if !r.legacyOutput && value == "agent" {
			r.edits = append(r.edits, r.edit(offset, string(GraphWorkflowTypeCLI)))
		}
	case reflect.TypeFor[GraphEventType]():
		if !r.legacyOutput && strings.HasPrefix(value, "agent") {
			r.edits = append(r.edits, r.edit(offset, "aiProvider"+strings.TrimPrefix(value, "agent")))
		}
	}
	return nil
}
