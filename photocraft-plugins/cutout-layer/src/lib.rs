#![no_std]

pc_trigger_common::define_photocraft_trigger!(
    r#"{"id":"com.photocraftcutout.layer","name":"Cutout: Cutout Layer","version":"1.0.0","kind":"filter","author":"PhotoCraft Cutout","description":"Remove background using the active Cutout model and place as a new transparent cutout layer.","params":{},"overlap":0,"area":"content"}"#
);
